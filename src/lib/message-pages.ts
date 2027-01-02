// Hydrate holds only the newest page of each conversation. Older pages come
// from the scrollback endpoint one at a time, when the reader reaches the top.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { api, MESSAGE_PAGE, visibleMessages, type Action, type AppState, type Bot, type Message } from "@/state/store";
import { missingRow, withOlderRows } from "@/state/row-places";
import { captureTranscriptAnchor, distanceFromTranscriptEdge, restoreTranscriptAnchor, restoreTranscriptScroll, type TranscriptAnchor } from "./bottom-follow";
import { TRANSCRIPT_TAIL_SIZE, TRANSCRIPT_WINDOW_SIZE, advanceWindow, focusWindow, shiftForPrepend, shouldAdvanceWindow, tailWindowStart } from "./transcript-window";
import { groupActivityRuns } from "./activity-runs";
import { withoutNotices } from "./shown-message";
import { workerAnchors, type WorkerRun } from "./worker-runs";
import { useChatPreview } from "./chat-preview";
import { useAskAgain, useAskAgainTurn } from "./use-when-back";

// rows a window reading back keeps mounted; the rest below unmount until the reader scrolls down
const EARLIER_CAP = TRANSCRIPT_WINDOW_SIZE * 2;
// rows one earlier load mounts at least, so long bubbles still bring a real page
const EARLIER_ROWS = 40;

const ROWS = "[data-mid], [data-run]";
const rowId = (row: Element) => row.getAttribute("data-mid") ?? row.getAttribute("data-run") ?? "";
/** Heights of the rows unmounted below the reader, per transcript. */
const heights = new WeakMap<HTMLElement, Map<string, number[]>>();

/** The browser adds padding and border to the height it is given for an undrawn box. */
function contentHeight(box: Element) {
  const style = getComputedStyle(box);
  return [style.paddingTop, style.paddingBottom, style.borderTopWidth, style.borderBottomWidth].reduce((left, edge) => left - (parseFloat(edge) || 0), box.getBoundingClientRect().height);
}

/** The mounted row that begins at this message. */
const rowAt = (viewport: HTMLElement, id: string | undefined) =>
  [...viewport.querySelectorAll(ROWS)].find((el) => el.getAttribute("data-mid") === id || el.getAttribute("data-run")?.endsWith(`:${id}`));

function keepHeights(viewport: HTMLElement) {
  const kept = heights.get(viewport) ?? new Map<string, number[]>();
  for (const row of viewport.querySelectorAll(ROWS)) kept.set(rowId(row), [...row.children].map(contentHeight));
  heights.set(viewport, kept);
}

/** A row mounted again counts as 80px until it is drawn; a swipe that runs into such rows is thrown back as they grow. */
function giveHeights(viewport: HTMLElement) {
  const kept = heights.get(viewport);
  if (!kept) return;
  for (const row of viewport.querySelectorAll(ROWS)) {
    const id = rowId(row);
    kept.get(id)?.forEach((height, i) => {
      const box = row.children[i];
      if (box instanceof HTMLElement && height > 0) box.style.containIntrinsicBlockSize = `auto ${height}px`;
    });
    kept.delete(id);
  }
}

export function createEarlierWindow(messages: Message[], {
  terminal, renders, workers,
}: { terminal: boolean; renders: (message: Message) => boolean; workers: readonly { run: WorkerRun }[] }) {
  // A worker, a tool run or a run of saves is one row on screen, however many messages it holds.
  const rowsFrom = (from: number) => {
    const list = from ? messages.slice(from) : messages;
    const anchors = workerAnchors(workers, list);
    const visible = (message: Message) => anchors.has(message.id)
      ? Boolean(anchors.get(message.id))
      : message.kind !== "launch" && renders(message);
    const indices = new Map(list.map((message, index) => [message.id, from + index]));
    return groupActivityRuns(list, terminal, visible).flatMap((item) => {
      const first = item.kind === "message" ? item.message : item.messages[0];
      const last = item.kind === "message" ? first : item.messages.at(-1)!;
      return visible(first) ? [{ first: indices.get(first.id)!, last: indices.get(last.id)! }] : [];
    });
  };
  let built: ReturnType<typeof rowsFrom> | undefined;
  const rows = () => built ??= rowsFrom(0);
  let tail: { from: number; known: number; firsts: Set<number> } | undefined;
  const start = (before: number, viewport: HTMLElement | null): number => {
    let size = TRANSCRIPT_WINDOW_SIZE;
    if (viewport && viewport.clientHeight > 0) {
      const mounted = [...viewport.querySelectorAll("[data-mid], [data-run]")].filter((row) =>
        !row.parentElement?.closest("[data-mid], [data-run]") && row.lastElementChild && row.lastElementChild.getBoundingClientRect().height > 0);
      if (mounted.length) size = Math.max(EARLIER_ROWS, Math.ceil(2 * viewport.clientHeight * mounted.length / viewport.scrollHeight));
    }
    let counted = 0;
    const all = rows();
    for (let i = all.length - 1; i >= 0; i--) if (all[i].last < before && ++counted >= size) return all[i].first;
    return 0;
  };
  /** Where a window reading back from `from` stops mounting, or null while it holds no more than the cap. */
  const end = (from: number, viewport: HTMLElement | null): number | null => {
    const all = rows();
    const at = all.findIndex((row) => row.first >= from);
    const cut = at < 0 ? undefined : all[at + EARLIER_CAP];
    if (!cut || !viewport) return null;
    // never unmount a row the reader is about to scroll onto
    const box = rowAt(viewport, messages[cut.first]?.id)?.lastElementChild?.getBoundingClientRect();
    if (box && box.height > 0 && box.top < viewport.getBoundingClientRect().bottom + viewport.clientHeight) return null;
    keepHeights(viewport);
    return cut.first;
  };
  /** Whether a row on screen begins at this message. */
  const starts = (index: number) => {
    // Only the newest rows are grouped until an older one is asked for, so a new message costs the same in a long chat.
    while (!tail || (index < tail.known && tail.from > 0)) {
      const from = Math.max(0, messages.length - (tail ? (messages.length - tail.from) * 4 : EARLIER_CAP * 2));
      const found = from ? rowsFrom(from) : rows();
      // the first row may have begun before the cut
      tail = { from, known: from ? found[1]?.first ?? messages.length : 0, firsts: new Set(found.map((row) => row.first)) };
    }
    return tail.firsts.has(index);
  };
  return { start, end, renders: starts };
}

/** The saved page before `before`; with `from`, the first shown line not loaded, also the lines from there up that this page lacks. */
export async function fetchOlderPage(threadId: string, before: string, pages = 1, from?: string): Promise<{ messages: Message[]; lines?: Message[]; hasMore: boolean }> {
  const page = await api(`/api/threads/${threadId}/messages?limit=${MESSAGE_PAGE}&before=${encodeURIComponent(before)}${pages > 1 ? `&pages=${pages}` : ""}${from ? `&from=${encodeURIComponent(from)}` : ""}`);
  return { messages: Array.isArray(page?.messages) ? page.messages : [], ...(Array.isArray(page?.lines) && { lines: page.lines }), hasMore: page?.hasMore === true };
}

/** An older page, with those before it until a shown line comes in or the chat is at its start. `current` is the chat while the page still fits on it. */
async function fetchShownPage(threadId: string, before: string, pages: number, from: string | undefined, current: () => Bot | undefined) {
  let page = await fetchOlderPage(threadId, before, pages, from);
  for (let bot = current(); bot && page.hasMore && page.messages.length; bot = current()) {
    const shown = new Set(visibleMessages(bot).map((message) => message.id));
    // the window itself pages to a last line not loaded yet, and stops for a jump
    if (!shown.size) break;
    const landed = { ...bot, messages: withOlderRows(bot, page) };
    if (visibleMessages(landed).some((message) => !shown.has(message.id))) break;
    const next = await fetchOlderPage(threadId, page.messages[0]!.id, pages, missingRow(landed.messages, bot.activeLeafId)).catch(() => null);
    if (!next) break;
    const messages = [...next.messages, ...page.messages];
    const saved = new Set(messages.map((message) => message.id));
    const lines = new Map([...next.lines ?? [], ...page.lines ?? []].filter((line) => !saved.has(line.id)).map((line) => [line.id, line]));
    page = { messages, lines: [...lines.values()], hasMore: next.hasMore };
    if (!next.messages.length) break;
  }
  return page;
}

/** Pixels a paged screen message left out. */
export function screenImageUrl(threadId: string, messageId: string): string {
  return `/api/threads/${threadId}/messages/${messageId}/image`;
}

/** The PC answered that the line no longer exists: asking again brings the same. */
const gone = (error: { status?: number } | undefined) => error?.status === 404;

type MessageLookup = { result: Promise<Message | null>; readers: number };
const lookups = new Map<string, MessageLookup>();

function lookupMessage(key: string, threadId: string, messageId: string): MessageLookup {
  const existing = lookups.get(key);
  if (existing) return existing;
  const result = api(`/api/threads/${threadId}/messages?around=${encodeURIComponent(messageId)}&limit=1`)
    .then((page: { messages?: Message[] } | null) => page?.messages?.find((message) => message.id === messageId) ?? null)
    .catch((error) => {
      if (!gone(error) && lookups.get(key) === lookup) lookups.delete(key);
      return null;
    });
  const lookup = { result, readers: 0 };
  lookups.set(key, lookup);
  return lookup;
}

/** A pinned or quoted message, fetched alone when it is older than every loaded page. */
export function useThreadMessage(threadId: string, messageId: string | undefined, held: Message | undefined): Message | undefined {
  const preview = useChatPreview();
  const [fetched, setFetched] = useState<{ key: string; message: Message } | null>(null);
  const key = messageId && !held && !preview ? `${threadId}:${messageId}` : undefined;
  const [turn, asking] = useAskAgainTurn();
  useEffect(() => {
    setFetched(null);
    if (!key || !messageId) return;
    const settled = asking();
    const lookup = lookupMessage(key, threadId, messageId);
    lookup.readers++;
    let alive = true;
    void lookup.result.then((message) => {
      if (alive && message) setFetched({ key, message });
      else if (alive && lookups.get(key) !== lookup) settled();
    });
    return () => {
      alive = false;
      if (--lookup.readers === 0 && lookups.get(key) === lookup) lookups.delete(key);
    };
  }, [key, threadId, messageId, turn, asking]);
  return held ?? (fetched && fetched.key === key ? fetched.message : undefined);
}

type JumpWindow = { key: string; targetId: string; messages: Message[]; hasMore: boolean; snapshot: number };

async function fetchAround(threadId: string, messageId: string, signal?: AbortSignal): Promise<{ rows: Message[]; hasMore: boolean }> {
  const page = await api(`/api/threads/${threadId}/messages?around=${encodeURIComponent(messageId)}&limit=${MESSAGE_PAGE}`, { signal });
  return { rows: Array.isArray(page?.messages) ? page.messages : [], hasMore: page?.hasMore === true };
}

/** The branch through `targetId` in a fetched window: its ancestors, then the
 * child on `active` at each fork, else the newest. */
function windowBranch(messages: Message[], targetId: string, active: Set<string>): Message[] {
  const byId = new Map(messages.map((message) => [message.id, message]));
  const children = new Map<string, Message>();
  for (const message of messages) {
    if (message.parentId && !active.has(children.get(message.parentId)?.id ?? "")) children.set(message.parentId, message);
  }
  const seen = new Set<string>();
  const path: Message[] = [];
  for (let cur = byId.get(targetId); cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
    seen.add(cur.id);
    path.unshift(cur);
  }
  for (let cur = children.get(targetId); cur && !seen.has(cur.id); cur = children.get(cur.id)) {
    seen.add(cur.id);
    path.push(cur);
  }
  return path;
}

export function jumpWindowMessages(rows: Message[], loaded: Message[], targetId: string, leafId: string | null | undefined): Message[] {
  if (!leafId) return rows;
  const byId = new Map([...rows, ...loaded].map((message) => [message.id, message]));
  const active = new Set<string>();
  for (let cur = byId.get(leafId); cur && !active.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) active.add(cur.id);
  return windowBranch(rows, targetId, active);
}

export function mergeForwardPage(messages: Message[], page: Message[], cursor: string): Message[] {
  const at = page.findIndex((message) => message.id === cursor);
  if (at < 0) return messages;
  const ids = new Set(messages.map((message) => message.id));
  const newer = page.slice(at + 1).filter((message) => {
    if (ids.has(message.id)) return false;
    ids.add(message.id);
    return true;
  });
  return newer.length ? [...messages, ...newer] : messages;
}

/** A bounded page around an old message, held apart from the live pages so a
 * jump never downloads the history in between. `key` scopes it to one view. */
export function useJumpWindow(
  dispatch: React.Dispatch<Action>,
  key: string,
  threadId: string,
  loaded: Message[],
  leafId: string | null | undefined,
  patches: Record<string, Message> | undefined,
  snapshot: number,
  focus: AppState["focusMessage"],
) {
  const [held, setHeld] = useState<JumpWindow | null>(null);
  const [opening, setOpening] = useState<(JumpWindow & { nonce: number }) | null>(null);
  // keyed: a lookup still hanging in one chat must not read as pending in the next
  const [pending, setPending] = useState<{ key: string; nonce: number } | null>(null);
  const inflight = useRef(false);
  const latest = useRef(0);
  // own counter, so a snapshot refetch never strands a jump still in flight
  const refetched = useRef(0);
  const forwardInflight = useRef(new Map<string, number>());
  const [forwardFailed, setForwardFailed] = useState<string | null>(null);
  // leaving the view drops the window; coming back opens at the newest message
  if (held && held.key !== key) setHeld(null);
  const focusNonce = focus && !focus.consumed && focus.threadId === threadId ? focus.nonce : null;
  // A selection and the lookup reply can land in the same render.
  if (opening) {
    setOpening(null);
    if (opening.key === key && opening.nonce === focusNonce) setHeld(opening);
  }
  const current = held?.key === key ? held : null;
  const committed = useRef({ current, key, loaded, leafId, snapshot });
  useLayoutEffect(() => { committed.current = { current, key, loaded, leafId, snapshot }; });
  const head = loaded[0]?.id;
  const saved = useMemo(() => {
    if (!current) return null;
    const rows = patches ? current.messages.map((message) => patches[message.id] ?? message) : current.messages;
    return jumpWindowMessages(rows, loaded, current.targetId, leafId);
  }, [current, patches, leafId, loaded]);
  const messages = saved && withoutNotices(saved);
  const askingJump = useAskAgain(() => { if (focus && focusNonce !== null) open(focus.messageId, focusNonce); });
  const open = useCallback(
    (messageId: string, nonce: number) => {
      const generation = ++latest.current;
      const settled = askingJump();
      setForwardFailed(null);
      setPending({ key, nonce });
      fetchAround(threadId, messageId)
        .then(({ rows, hasMore }) => {
          if (generation !== latest.current) return;
          // reaches the loaded pages: join them instead of opening a detached window
          const joins = head ? rows.findIndex((message) => message.id === head) : -1;
          if (joins >= 0) dispatch({ type: "olderMessages", threadId, before: head!, messages: rows.slice(0, joins), hasMore, focusNonce: nonce });
          else setOpening({ key, targetId: messageId, messages: rows, hasMore, snapshot, nonce });
        })
        .catch((error) => { if (!gone(error)) settled(); })
        .finally(() => {
          if (generation === latest.current) setPending(null);
        });
    },
    [dispatch, key, threadId, head, snapshot, askingJump],
  );
  // a snapshot clears the patches the window shows; refetch so the server's copy replaces the stale rows
  const refresh = () => {
    if (!current || current.snapshot === snapshot) return;
    const generation = ++refetched.current;
    const settled = askingRefresh();
    fetchAround(threadId, current.targetId)
      .then(({ rows, hasMore }) => {
        if (generation !== refetched.current) return;
        setHeld((w) => {
          if (!w || w.key !== key || w.targetId !== current.targetId) return w;
          // The reader can page past either end of the refreshed page while it loads.
          const ids = new Set(rows.map((message) => message.id));
          const first = w.messages.findIndex((message) => ids.has(message.id));
          const last = w.messages.findLastIndex((message) => ids.has(message.id));
          const prefix = first > 0 ? w.messages.slice(0, first) : [];
          const suffix = last >= 0 ? w.messages.slice(last + 1) : [];
          return { ...w, messages: [...prefix, ...rows, ...suffix], hasMore: first > 0 ? w.hasMore : hasMore, snapshot };
        });
      })
      .catch((error) => { if (!gone(error)) settled(); });
  };
  const askingRefresh = useAskAgain(refresh);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(refresh, [snapshot]);
  const left = useRef<{ before: string; beforeCommit?: () => void; pages: number } | null>(null);
  const askingOlder = useAskAgain(() => { if (left.current && left.current.before === current?.messages[0]?.id) older(left.current.beforeCommit, undefined, left.current.pages); });
  const older = useCallback(
    (beforeCommit?: () => void, onFail?: () => void, pages = 1) => {
      const before = current?.messages[0]?.id;
      if (!current?.hasMore || !before || inflight.current) return;
      inflight.current = true;
      const settled = askingOlder();
      left.current = { before, beforeCommit, pages };
      fetchOlderPage(threadId, before, pages)
        .then((page) => {
          inflight.current = false;
          beforeCommit?.();
          setHeld((w) => {
            if (!w || w.key !== key || w.messages[0]?.id !== before) return w;
            const ids = new Set(w.messages.map((message) => message.id));
            return { ...w, messages: [...page.messages.filter((message) => !ids.has(message.id)), ...w.messages], hasMore: page.hasMore };
          });
        })
        .catch(() => { inflight.current = false; onFail?.(); settled(); });
    },
    [current, key, threadId, askingOlder],
  );
  const cursor = saved?.at(-1)?.id;
  const forwardKey = current && cursor ? `${key}:${current.targetId}:${cursor}:${snapshot}` : null;
  const newer = useCallback(
    (beforeCommit: (rows: Message[]) => void) => {
      const generation = latest.current;
      if (!current || !messages || !cursor || !forwardKey || forwardInflight.current.get(key) === generation) return;
      // A prepend can pass the whole search window. Keep its indices until the view shifts for the prefix.
      const live = visibleMessages({ messages: loaded, activeLeafId: leafId, hasMore: true });
      const start = live.findIndex((row) => row.id === messages[0]!.id);
      if (start >= 0 && messages.every((row, i) => row.id === live[start + i]?.id)) {
        beforeCommit(live.slice(start));
        setHeld(null);
        return;
      }
      forwardInflight.current.set(key, generation);
      setForwardFailed(null);
      const valid = () => {
        const now = committed.current;
        return generation === latest.current && now.key === key && now.current?.targetId === current.targetId && now.current?.snapshot === current.snapshot && now.snapshot === snapshot && now.loaded[0]?.id === head;
      };
      fetchAround(threadId, cursor, AbortSignal.timeout(10_000))
        .then(({ rows }) => {
          if (!valid()) return;
          const held = committed.current.current!;
          const { loaded, leafId } = committed.current;
          const next = mergeForwardPage(held.messages, rows, cursor);
          const joins = head ? next.findIndex((message) => message.id === head) : -1;
          const visible = jumpWindowMessages(next, loaded, held.targetId, leafId);
          if (joins < 0 && visible.at(-1)?.id === cursor) {
            setForwardFailed(forwardKey);
            return;
          }
          const joined = joins >= 0 ? [...next.slice(0, joins), ...loaded] : next;
          beforeCommit(withoutNotices(jumpWindowMessages(joined, loaded, held.targetId, leafId)));
          if (joins >= 0) {
            dispatch({ type: "olderMessages", threadId, before: head!, messages: next.slice(0, joins), hasMore: held.hasMore });
            setHeld(null);
          } else setHeld({ ...held, messages: next });
        })
        .catch(() => { if (valid()) setForwardFailed(forwardKey); })
        .finally(() => { if (forwardInflight.current.get(key) === generation) forwardInflight.current.delete(key); });
    },
    [current, cursor, dispatch, forwardKey, head, key, leafId, loaded, messages, snapshot, threadId],
  );
  const close = useCallback(() => {
    latest.current++;
    setPending(null);
    setOpening(null);
    setHeld(null);
    setForwardFailed(null);
  }, []);
  /** Back to the end by hand: a search still live would take the reader to its old hit once that page loads. */
  const cancel = () => {
    close();
    if (focusNonce !== null) dispatch({ type: "focusMessageConsumed", nonce: focusNonce });
  };
  // A reconnect can leave the reader outside the live page. Keep the old rows until the refetch above lands.
  const hold = (targetId: string, hasMore: boolean) => {
    const before = committed.current;
    if (!current && before.key === key && before.snapshot !== snapshot && focusNonce === null) {
      setHeld({ key, targetId, messages: before.loaded, hasMore, snapshot: before.snapshot });
      return true;
    }
    return false;
  };
  return { messages, hold, snapshot: current?.snapshot ?? snapshot, hasMore: Boolean(current?.hasMore), pending: pending?.key === key && pending.nonce === focusNonce, forwardFailed: forwardFailed === forwardKey && forwardKey !== null, open, older, newer, close, cancel };
}

type ReadingWindow = { key: string; start: number; end: number | null; expanded?: boolean; size?: number };

export function useTranscriptHead({
  key, shown, window, setWindow, startIndex, earlier, jump, follow, hasMore, scrollRef, previousScrollTop, revealOlder,
}: {
  key: string;
  shown: Message[];
  window: ReadingWindow;
  setWindow: React.Dispatch<React.SetStateAction<ReadingWindow>>;
  startIndex: number;
  earlier: ReturnType<typeof createEarlierWindow>;
  jump: Pick<ReturnType<typeof useJumpWindow>, "snapshot" | "hold">;
  follow: boolean;
  hasMore: boolean;
  scrollRef: React.RefObject<HTMLElement | null>;
  previousScrollTop: React.RefObject<number>;
  revealOlder: React.RefObject<boolean>;
}) {
  const head = shown[0]?.id;
  const [page, setPage] = useState({ key, head, snapshot: jump.snapshot });
  const first = useRef<{ id?: string; index: number; hasMore: boolean }>({ index: 0, hasMore });
  const place = useRef<TranscriptAnchor | null>(null);
  useLayoutEffect(() => {
    first.current = { id: shown[startIndex]?.id, index: startIndex, hasMore };
    const el = scrollRef.current;
    if (place.current && el && !follow) {
      restoreTranscriptAnchor(el, place.current);
      previousScrollTop.current = el.scrollTop;
    }
    place.current = null;
  });
  if (page.head === head && page.key === key && page.snapshot === jump.snapshot) return;
  const nextPage = { key, head, snapshot: jump.snapshot };
  if (page.key !== key || window.key !== key || page.head === head) return setPage(nextPage);
  if (!page.head) {
    setWindow({ key, start: tailWindowStart(shown.length, window.size ?? TRANSCRIPT_TAIL_SIZE, earlier.renders), end: null, size: window.size });
    return setPage(nextPage);
  }
  const prepended = shown.findIndex((message) => message.id === page.head);
  if (prepended > 0) {
    const reveal = revealOlder.current;
    revealOlder.current = false;
    setWindow((w) => shiftForPrepend(w, prepended, reveal, reveal ? prepended - earlier.start(prepended, scrollRef.current) : undefined));
    return setPage(nextPage);
  }
  const { id, index } = first.current;
  const at = id ? shown.findIndex((message) => message.id === id) : -1;
  if (at >= 0) {
    setWindow((w) => shiftForPrepend(w, at - index, false));
  } else if (!follow && page.snapshot !== jump.snapshot) {
    const reading = captureTranscriptAnchor(scrollRef.current);
    const target = reading ? shown.findIndex((message) => reading.id === message.id || reading.id.endsWith(`:${message.id}`)) : -1;
    if (target >= 0) {
      place.current = reading;
      const plain = { start: tailWindowStart(shown.length, TRANSCRIPT_TAIL_SIZE, earlier.renders), end: null };
      const next = focusWindow(plain, shown.length, target, TRANSCRIPT_WINDOW_SIZE, earlier.renders);
      setWindow({ key, ...next, expanded: next !== plain && next.end === null });
    } else if (hasMore && (reading || (id && (window.expanded || window.end !== null)))) {
      if (jump.hold(reading?.id.split(":").at(-1) ?? id!, first.current.hasMore)) return;
    }
  }
  setPage(nextPage);
}

export function useForwardWindow<W extends { key: string; start: number; end: number | null; expanded?: boolean }>({
  key, window, shown, startIndex, endIndex, jump, scrollRef, previousScrollTop, setWindow, pauseFollow, renders, size,
}: {
  key: string;
  window: W;
  shown: Message[];
  startIndex: number;
  endIndex: number;
  jump?: Pick<ReturnType<typeof useJumpWindow>, "messages" | "forwardFailed" | "newer">;
  scrollRef: React.RefObject<HTMLElement | null>;
  previousScrollTop: React.RefObject<number>;
  setWindow: React.Dispatch<React.SetStateAction<W>>;
  pauseFollow: () => void;
  renders?: (rows: Message[]) => (index: number) => boolean;
  size?: number;
}) {
  const anchor = useRef<{ key: string; row: TranscriptAnchor | null } | null>(null);
  const changing = useRef(false);
  const committed = useRef({ window, endIndex });
  useLayoutEffect(() => { committed.current = { window, endIndex }; });
  useLayoutEffect(() => {
    changing.current = false;
    const el = scrollRef.current;
    if (el && anchor.current?.key === key) {
      giveHeights(el);
      if (anchor.current.row) restoreTranscriptAnchor(el, anchor.current.row);
      previousScrollTop.current = el.scrollTop;
    }
    anchor.current = null;
  }, [key, shown, startIndex, endIndex, scrollRef, previousScrollTop]);
  return (movingDown: boolean, retry = false) => {
    const el = scrollRef.current;
    if (!el || (!jump?.messages && endIndex >= shown.length) || changing.current) return;
    if (!retry && (jump?.forwardFailed || !shouldAdvanceWindow(movingDown, distanceFromTranscriptEdge(el), el.clientHeight, el.scrollHeight))) return;
    const commit = (rows: Message[]) => {
      const now = committed.current;
      if (now.window !== window) {
        // A null end would mount the new page even though this advance was discarded.
        if (now.window.key === key && now.window.end === null) setWindow((current) => current === now.window ? { ...current, end: now.endIndex } : current);
        return;
      }
      const next = advanceWindow(startIndex, endIndex, rows.length, size, renders?.(rows));
      // short newest rows: wait at the last screen rather than unmount the row being read
      if (!retry && distanceFromTranscriptEdge(el) > el.clientHeight
        && (rowAt(el, rows[next.start]?.id)?.lastElementChild?.getBoundingClientRect().top ?? -Infinity) > el.getBoundingClientRect().top) return;
      changing.current = true;
      pauseFollow();
      anchor.current = { key, row: captureTranscriptAnchor(el) };
      setWindow((current) => current === window ? { ...current, ...next } : current);
    };
    // drawn before the swipe moves on, or the place put back is one it already left
    if (endIndex < shown.length) flushSync(() => commit(shown));
    else jump?.newer(commit);
  };
}

export function useEarlierPage({
  key, shown, startIndex, hasMore, scrollRef, previousScrollTop, expand, settle,
}: {
  key: string;
  shown: Message[];
  startIndex: number;
  hasMore: boolean;
  scrollRef: React.RefObject<HTMLElement | null>;
  previousScrollTop: React.RefObject<number>;
  expand: (onFail: () => void, beforeCommit: () => boolean, pages: number) => void;
  /** After the last batch of a load lands and the reader's place is restored. */
  settle: () => void;
}) {
  const pending = useRef<{ key: string; landed: boolean; height: number; screen: number; added: number; anchor: TranscriptAnchor | null; top: number } | null>(null);
  const latest = useRef({ expand, settle });
  useLayoutEffect(() => { latest.current = { expand, settle }; });
  const fail = () => { if (pending.current?.key === key) pending.current = null; };
  const measure = () => {
    const page = pending.current;
    const el = scrollRef.current;
    if (!page || !el || page.key !== key) return false;
    // Fresh per batch: the reader may have scrolled since the last one landed.
    page.anchor = captureTranscriptAnchor(el);
    page.height = el.scrollHeight;
    page.top = el.scrollTop;
    page.landed = true;
    return page.anchor !== null;
  };
  useLayoutEffect(() => {
    const page = pending.current;
    const el = scrollRef.current;
    if (!page || !el) return;
    if (page.key !== key) { pending.current = null; return; }
    // A live message changes `shown` too; only the commit measure() armed is the batch.
    if (!page.landed) return;
    page.landed = false;
    // A fold's id comes from its first message, so growing it upward retires the anchor.
    const anchored = page.anchor !== null && restoreTranscriptAnchor(el, page.anchor);
    if (page.anchor && !anchored) restoreTranscriptScroll(el, { scrollHeight: page.height, scrollTop: page.top });
    previousScrollTop.current = el.scrollTop;
    page.added += anchored ? el.scrollTop - page.top : el.scrollHeight - page.height;
    if (!hasMore || page.added >= page.screen) { fail(); latest.current.settle(); return; }
    // Stored pages can fold to nothing; keep going until a screen actually lands.
    latest.current.expand(fail, measure, 5);
  }, [key, shown, startIndex, hasMore, scrollRef, previousScrollTop]);
  const show = () => {
    if (pending.current?.key === key) return;
    const el = scrollRef.current;
    pending.current = el && el.clientHeight > 0
      ? { key, landed: false, height: el.scrollHeight, screen: el.clientHeight, added: 0, anchor: null, top: el.scrollTop }
      : null;
    // drawn before the finger moves on, as in useForwardWindow
    flushSync(() => expand(fail, measure, pending.current ? 5 : 1));
  };
  // Jump to latest or a send returns to the live tail; a page still loading must not reopen scrollback.
  return [show, () => { pending.current = null; }] as const;
}

/** Loads the page before `oldestId`, one request at a time; a call while one loads joins it.
 * `beforeCommit` runs just before the page lands, so a caller can measure the old layout. */
export function useOlderMessages(
  dispatch: React.Dispatch<Action>,
  threadId: string,
  oldestId: string | undefined,
  hasMore: boolean | undefined,
  /** The first shown line not loaded; a group shows its rows as they come. */
  missing?: () => string | undefined,
  /** The chat, to go on past a page that brings none of its shown lines. */
  bot?: Bot,
) {
  // A pending page must not block a new thread or cursor.
  const inflight = useRef(new Map<string, { measures: (() => void)[]; fails: (() => void)[] }>());
  const current = useRef({ threadId, oldestId, missing, bot });
  useLayoutEffect(() => {
    current.current = { threadId, oldestId, missing, bot };
    // a view that is gone still gets the page on its way, but asks for none after it
    return () => { current.current.bot = undefined; };
  }, [threadId, oldestId, missing, bot]);
  const left = useRef<{ key: string; measures: (() => void)[]; pages: number } | null>(null);
  const asking = useAskAgain(() => {
    const page = left.current;
    if (page?.key === `${threadId}:${oldestId}`) load(() => { for (const measure of page.measures) measure(); }, undefined, page.pages);
  });
  const load = useCallback(
    (beforeCommit?: () => void, onFail?: () => void, pages = 1) => {
      if (!hasMore || !oldestId) return;
      const key = `${threadId}:${oldestId}`;
      const joined = inflight.current.get(key);
      const waiting = joined ?? { measures: [], fails: [] };
      if (beforeCommit) waiting.measures.push(beforeCommit);
      if (onFail) waiting.fails.push(onFail);
      if (joined) return;
      inflight.current.set(key, waiting);
      const settled = asking();
      left.current = { key, measures: waiting.measures, pages };
      const fits = () => current.current.threadId === threadId && current.current.oldestId === oldestId ? current.current.bot : undefined;
      fetchShownPage(threadId, oldestId, pages, current.current.threadId === threadId ? current.current.missing?.() : undefined, fits)
        .then((page) => {
          inflight.current.delete(key);
          const visible = current.current.threadId === threadId;
          if (visible && current.current.oldestId !== oldestId) {
            for (const fail of waiting.fails) fail();
            return;
          }
          if (visible) for (const measure of waiting.measures) measure();
          dispatch({ type: "olderMessages", threadId, before: oldestId, ...page });
          settled(true);
        })
        .catch(() => {
          inflight.current.delete(key);
          for (const fail of waiting.fails) fail();
          settled();
        });
    },
    [dispatch, threadId, oldestId, hasMore, asking],
  );
  return load;
}
