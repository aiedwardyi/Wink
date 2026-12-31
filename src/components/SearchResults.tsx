// Message hits under the sidebar's search box. The box already filters bots
// by name; from two characters on it also asks the server for messages
// across every bot task and room, and a click lands on the message — right
// bot, right task, right branch — rather than just opening the chat.
import { useEffect, useState } from "react";
import { GitBranch, Wrench } from "lucide-react";
import { api, useStoreDispatch, useStoreRead, useStoreSelect } from "@/state/store";
import { BotAvatar } from "./Avatar";
import { dayOrTime } from "./DaySeparator";
import { cn } from "@/lib/cn";
import type { SearchHit } from "@/lib/search-hit";
import { highlightParts } from "@/lib/chat-find";
import { landOnSearchHit } from "@/lib/focus-message";
import { useI18n } from "@/lib/i18n";
import { listedSearchHits } from "@/lib/sidebar-order";
import { serverWords } from "@/lib/server-error-text";
import { useAskAgainTurn } from "@/lib/use-when-back";
import { ErrorDetails } from "./ErrorDetails";

export const MIN_QUERY = 2;

export function SearchResults({ query, onLanded, onReselect }: { query: string; onLanded: () => void; onReselect?: () => void }) {
  const { t, locale } = useI18n();
  const dispatch = useStoreDispatch();
  const readStore = useStoreRead();
  const [found, setFound] = useState<{ query: string; hits: SearchHit[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const state = useStoreSelect((store) => (found ? store : null));
  const q = query.trim();
  const [turn, asking] = useAskAgainTurn();

  useEffect(() => {
    setFound(null);
    setError(null);
    if (q.length < MIN_QUERY) return;
    const settled = asking();
    let alive = true;
    const request = new AbortController();
    api(`/api/search?q=${encodeURIComponent(q)}&limit=40`, { signal: request.signal })
      .then((r: { hits: SearchHit[] }) => alive && setFound({ query: q, hits: r.hits }))
      .catch((e: unknown) => { if (alive) { setError(serverWords(e)); settled(); } });
    return () => {
      alive = false;
      request.abort();
    };
  }, [q, turn, asking]);

  if (q.length < MIN_QUERY) return null;

  const hits = found?.query === q ? found.hits : null;
  const shown = hits && state && listedSearchHits(hits, state.groups);

  const land = async (hit: SearchHit) => {
    const store = readStore();
    if (store.selectedId === (hit.botId ?? hit.groupId)) onReselect?.();
    try {
      // the find bar looks for the whole search, which a line found by its words apart does not hold
      if (await landOnSearchHit(hit, store, dispatch, hit.matches === 0 ? undefined : q)) onLanded();
    } catch (e) {
      dispatch({ type: "error", message: e instanceof Error ? e.message : String(e) });
    }
  };

  return (
    <div data-search-results="" className="mt-2 border-t border-hairline/40 pt-2">
      <div className="px-3 pb-1 text-[11px] font-medium uppercase tracking-wide text-ink-secondary">
        {shown
          ? t("search.messagesCount", { count: `${shown.length}${hits?.length === 40 ? "+" : ""}` })
          : t("palette.messages")}
      </div>
      {error && (
        <div className="px-3 py-2 text-[12.5px] text-danger">
          <div>{t("search.error")}</div>
          <ErrorDetails raw={error} />
        </div>
      )}
      {shown && shown.length === 0 && !error && <div className="px-3 py-3 text-[13px] text-ink-secondary">{t("search.noMatch", { query: q })}</div>}
      {shown?.map((hit) => {
        const bot = hit.botId ? state?.bots.find((b) => b.id === hit.botId) : undefined;
        const place = [hit.groupId && hit.from ? hit.name : "", hit.task].filter(Boolean).join(" · ");
        return (
          <button
            key={`${hit.threadId}:${hit.messageId}`}
            data-list-press={`${hit.threadId}:${hit.messageId}`}
            onClick={() => void land(hit)}
            className="flex w-full items-start gap-2.5 rounded-lg px-3 py-2 text-left hover:bg-raised/50"
          >
            {bot ? (
              <BotAvatar bot={bot} state="idle" size={26} animated={false} />
            ) : (
              <span className="flex size-[26px] shrink-0 items-center justify-center rounded-full bg-raised text-[11px] text-ink-secondary">#</span>
            )}
            <span className="min-w-0 flex-1">
              <span className="flex items-baseline gap-1.5 text-[12px] text-ink-secondary">
                {/* with a group or a task, the cap leaves room for the time and a bit of it */}
                <span className={cn("truncate font-medium text-ink", place && "max-w-[65%] shrink-0")}><Highlighted text={hit.from ?? hit.name} query={q} /></span>
                {place ? <span className="truncate">· <Highlighted text={place} query={q} /></span> : null}
                <span className="ml-auto shrink-0 tabular-nums">{dayOrTime(hit.at, t, locale)}</span>
              </span>
              <span className={cn("mt-0.5 line-clamp-2 text-[12.5px] leading-snug", hit.role === "user" ? "text-ink" : "text-ink-secondary")}>
                {hit.kind === "activity" && <Wrench size={11} className="mr-1 inline text-ink-secondary" />}
                <Highlighted text={hit.snippet} query={hit.snippet.toLowerCase().slice(hit.matchStart, hit.matchStart + hit.matchLength) || q} />
              </span>
              {!hit.onActivePath && (
                <span className="mt-0.5 flex items-center gap-1 text-[11px] text-ink-secondary">
                  <GitBranch size={10} /> {t("search.otherVersion")}
                </span>
              )}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Highlighted({ text, query }: { text: string; query: string }) {
  return highlightParts(text, query).map((part, index) =>
    part.match ? (
      <mark key={index} className="rounded-sm bg-accent/25 px-0.5 text-ink">{part.text}</mark>
    ) : (
      <span key={index}>{part.text}</span>
    ),
  );
}
