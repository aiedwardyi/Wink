import { useEffect, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronUp, Search, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { isImeKey } from "@/lib/composer-enter";
import { findHitIndex, findStops, setFindCurrent, stepFind, watchChatFindHighlight, type FindStop } from "@/lib/chat-find";
import { landOnSearchHit, restoreChatChrome } from "@/lib/focus-message";
import { holdFocus } from "@/lib/return-focus";
import type { SearchHit } from "@/lib/search-hit";
import { isTerminalSkin, useSkin } from "@/lib/skins";
import { api, useStore } from "@/state/store";
import { useI18n } from "@/lib/i18n";
import { trackFeatureOnce } from "@/lib/usage-stats";
import { useBackLayer } from "@/lib/use-back-layer";
import { useAskAgainTurn } from "@/lib/use-when-back";

const PAGE = 100;
// the newest hit comes alone first: a page of a long chat reads every row, and the first highlight needs one
const FIRST = 1;

export function ChatFindBar({
  threadId,
  initialQuery = "",
  initialMessageId = null,
  onClose,
}: {
  threadId: string;
  initialQuery?: string;
  initialMessageId?: string | null;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { state, dispatch, chatChoice } = useStore();
  // default skins draw a tool row as its name, so output must not match there
  const view = isTerminalSkin(useSkin()) ? "" : "&view=chips";
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<() => void>(undefined);
  const requestRef = useRef(0);
  const choiceRef = useRef(0);
  const anchorRef = useRef(initialMessageId);
  const anchorQueryRef = useRef(initialQuery);
  const hitsQueryRef = useRef("");
  const pagingRef = useRef(false);
  const stepIntoPage = useRef(false);
  const freshRef = useRef(false);
  const [query, setQuery] = useState(initialQuery);
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [more, setMore] = useState(false);
  const [index, setIndex] = useState(0);
  const [status, setStatus] = useState<"searching" | "failed" | null>(null);
  const [turn, asking] = useAskAgainTurn();
  const stops = useMemo(() => findStops(hits), [hits]);

  useEffect(() => {
    returnFocus.current = holdFocus(inputRef.current!.closest("[data-chat-find]"));
    if (!anchorRef.current || !document.activeElement?.closest("[data-sidebar-search]")) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
    return () => {
      setFindCurrent(null);
      restoreChatChrome();
    };
  }, []);

  const close = () => {
    onClose();
    if (document.getSelection()?.isCollapsed ?? true) returnFocus.current?.();
  };
  useBackLayer(true, close);

  // a page goes on from the last hit's place, which stays put even when a sync removes that row
  const searchPath = (text: string, before?: SearchHit, limit = PAGE) =>
    `/api/search?q=${encodeURIComponent(text)}&limit=${limit}&threadId=${encodeURIComponent(threadId)}${view}` +
    (before ? `&before=${encodeURIComponent(before.messageId)}&at=${before.at}&row=${before.row}` : "");

  useEffect(() => {
    const trimmed = query.trim();
    const request = ++requestRef.current;
    choiceRef.current = chatChoice.current;
    pagingRef.current = false;
    setFindCurrent(null);
    setHits([]);
    setMore(false);
    setIndex(0);
    if (!trimmed) {
      hitsQueryRef.current = "";
      setStatus(null);
      return;
    }
    setStatus("searching");
    const timer = window.setTimeout(() => {
      const settled = asking();
      void api(searchPath(trimmed, undefined, FIRST))
        .then(async (body) => {
          if (request !== requestRef.current) return;
          let found: SearchHit[] = Array.isArray(body?.hits) ? body.hits : [];
          let more = body?.more === true;
          hitsQueryRef.current = trimmed;
          freshRef.current = true;
          if (more && found.length) {
            // land on the newest hit while the rest of the page is read; the count waits for it
            pagingRef.current = true;
            setHits(found);
            setMore(false);
            // the page again from just past the newest hit, which it reads as it stands now: a sync can edit or remove it meanwhile
            const newest = found[0]!;
            const rest = await api(searchPath(trimmed, { ...newest, row: newest.row! + 1 }));
            if (request !== requestRef.current) return;
            pagingRef.current = false;
            found = Array.isArray(rest?.hits) ? rest.hits : [];
            more = rest?.more === true;
            // it no longer matches: land on the hit now newest
            if (found[0]?.messageId !== newest.messageId) freshRef.current = true;
          }
          setHits(found);
          trackFeatureOnce("find.use");
          setMore(more);
          setStatus(null);
        })
        .catch((error) => {
          if (request !== requestRef.current) return;
          setMore(pagingRef.current);
          pagingRef.current = false;
          setStatus("failed");
          dispatch({ type: "error", message: error instanceof Error ? error.message : "Search failed" });
          settled();
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      requestRef.current++;
    };
    // searchPath reads threadId and view, both listed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dispatch, query, threadId, view, turn, asking, chatChoice]);

  const land = (next: number, list: FindStop<SearchHit>[] = stops) => {
    const stop = list[next];
    if (!stop) return;
    setIndex(next);
    setFindCurrent({ messageId: stop.hit.messageId, query, occurrence: stop.occurrence });
    void landOnSearchHit(stop.hit, state, dispatch).catch((error) =>
      dispatch({ type: "error", message: error instanceof Error ? error.message : "That message is unavailable" }),
    );
    choiceRef.current = chatChoice.current;
  };
  // Past the oldest loaded hit: fetch the next older page, then step into it.
  const loadOlder = () => {
    const last = hits.at(-1);
    if (!last || pagingRef.current) return;
    pagingRef.current = true;
    const request = requestRef.current;
    void api(searchPath(query.trim(), last))
      .then((body) => {
        if (request !== requestRef.current) return;
        const page: SearchHit[] = Array.isArray(body?.hits) ? body.hits : [];
        const all = [...hits, ...page];
        setHits(all);
        setMore(body?.more === true && page.length > 0);
        if (stepIntoPage.current && choiceRef.current === chatChoice.current) land(stops.length, findStops(all));
      })
      .catch((error) => {
        if (request !== requestRef.current) return;
        dispatch({ type: "error", message: error instanceof Error ? error.message : "Search failed" });
      })
      .finally(() => {
        if (request === requestRef.current) pagingRef.current = false;
      });
  };
  const move = (delta: 1 | -1) => {
    const next = stepFind(index, delta, stops.length, more);
    stepIntoPage.current = next === "more";
    if (next === "more") loadOlder();
    else if (next !== null) land(next);
  };

  // First result set starts on the clicked row, else the newest copy. Older pages keep the place.
  useEffect(() => {
    if (!freshRef.current || !stops.length || hitsQueryRef.current !== query.trim() || choiceRef.current !== chatChoice.current) return;
    const wanted = query.trim() === anchorQueryRef.current.trim() ? anchorRef.current : null;
    const next = findHitIndex(stops, wanted);
    // the newest hit alone, and the clicked row is further back: wait for the rest of the page
    if (next == null && pagingRef.current) return;
    freshRef.current = false;
    anchorRef.current = null;
    if (next == null) return;
    land(next);
    // `land` intentionally reads the state that produced this result set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stops, query]);

  useEffect(() => {
    const root = inputRef.current?.closest("main")?.querySelector("[data-orbit-transcript]");
    if (!(root instanceof HTMLElement)) return;
    return watchChatFindHighlight(root, query);
  }, [query]);

  const total = more ? `${stops.length}+` : stops.length;
  return (
    <div data-chat-find className="w-full px-5 pb-2">
      <div className="flex items-center gap-1.5 rounded-xl border border-hairline/50 bg-panel px-2 py-1.5 shadow-sm max-[330px]:flex-wrap">
        <Search size={15} className="shrink-0 text-ink-secondary" />
        <input
          ref={inputRef}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              close();
            } else if (event.key === "Enter" && !isImeKey(event.nativeEvent)) {
              event.preventDefault();
              move(event.shiftKey ? -1 : 1);
            }
          }}
          placeholder={t("find.placeholder")}
          aria-label={t("find.placeholder")}
          className="min-w-0 flex-1 bg-transparent px-1 text-[13px] text-ink outline-none placeholder:text-ink-secondary max-[330px]:basis-[calc(100%-21px)]"
        />
        <span className={cn("ml-auto text-right text-[11.5px] tabular-nums text-ink-secondary", query && "min-w-[58px]")}>
          {status === "searching" ? t("find.searching") : stops.length ? t("find.of", { current: index + 1, total })
            : status === "failed" ? t("search.error") : query.trim() ? t("find.noResults") : ""}
        </span>
        <button
          type="button"
          onClick={() => move(1)}
          disabled={stepFind(index, 1, stops.length, more) === null}
          aria-label={t("find.older")}
          title={t("find.older")}
          className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
        >
          <ChevronUp size={15} />
        </button>
        <button
          type="button"
          onClick={() => move(-1)}
          disabled={stepFind(index, -1, stops.length, more) === null}
          aria-label={t("find.newer")}
          title={t("find.newer")}
          className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-30"
        >
          <ChevronDown size={15} />
        </button>
        <button
          type="button"
          onClick={close}
          aria-label={t("find.close")}
          className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={15} />
        </button>
      </div>
    </div>
  );
}
