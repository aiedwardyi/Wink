// ⌘K switcher: bots and rooms from local state, transcript hits from
// /api/search. Self-contained — owns its open state and its global chord,
// so App.tsx only mounts it.
import { useEffect, useRef, useState } from "react";
import { Bot as BotIcon, Bug, MessageSquare, Search, Users } from "lucide-react";
import { api, useStoreDispatch, useStoreSelect, type Bot, type Group } from "@/state/store";
import { rankByName } from "@/lib/palette-rank";
import { listedGroups, listedSearchHits } from "@/lib/sidebar-order";
import { cn } from "@/lib/cn";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { useI18n } from "@/lib/i18n";
import { usePresence } from "@/lib/use-presence";
import { switchVia, trackFeature, trackScreen } from "@/lib/usage-stats";
import { isPhone } from "@/lib/phone-swipe";
import { KEY_CHIP, SHORTCUTS, shortcutLabel, sidebarBotIds } from "@/lib/shortcuts";
import { isImeKey } from "@/lib/composer-enter";
import { serverWords } from "@/lib/server-error-text";
import { useAskAgainTurn } from "@/lib/use-when-back";
import { ErrorDetails } from "./ErrorDetails";

type PaletteCommand = {
  kind: "command";
  id: "inspector";
  label: string;
  description: string;
};

type PaletteEntry =
  | { kind: "bot"; bot: Bot }
  | { kind: "room"; group: Group }
  | PaletteCommand
  | { kind: "message"; hit: SearchHit }
  | { kind: "more" };

export function CommandPalette({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open) trackScreen("palette"); }, [open]);
  const presence = usePresence(open);
  const state = useStoreSelect((store) => (presence.mounted ? store : null));
  const [query, setQuery] = useState("");
  // null: the message search for this query is still out
  const [messageHits, setMessageHits] = useState<SearchHit[] | null>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [moreHits, setMoreHits] = useState(false);
  const searchRun = useRef(0);
  const [cursor, setCursor] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The chord fires from anywhere — Shell's app-wide shortcuts (⌘N, ⌘1–9)
  // set the precedent of not guarding against focused inputs, and a
  // modifier chord never collides with typing.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === SHORTCUTS.palette[1].toLowerCase() && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // fresh palette every open; stale queries from last time would flash
  useEffect(() => {
    if (!open) return;
    setQuery("");
    setMessageHits([]);
    setCursor(0);
    // a reopen during the fade reuses the input, so autoFocus does not run again
    inputRef.current?.focus();
  }, [open]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    window.addEventListener("orbit:close-palette", close);
    return () => window.removeEventListener("orbit:close-palette", close);
  }, [open]);

  const q = query.trim().toLowerCase();

  const [turn, asking] = useAskAgainTurn();
  // Same pattern as the sidebar search: names answer instantly
  // from local state, transcript hits arrive a beat later, and a stale
  // response for an outdated query is dropped.
  useEffect(() => {
    searchRun.current++;
    if (!open || !q) {
      setMessageHits([]);
      return;
    }
    // Results for the previous query must not remain clickable while the
    // request for this query is pending.
    setMessageHits(null);
    setSearchError(null);
    setMoreHits(false);
    let alive = true;
    const settled = asking();
    const request = new AbortController();
    api(`/api/search?q=${encodeURIComponent(q)}&limit=12`, { signal: request.signal })
      .then((result: { hits?: SearchHit[]; more?: boolean }) => {
        if (!alive) return;
        setMessageHits(result.hits ?? []);
        setMoreHits(Boolean(result.more));
      })
      .catch((error) => { if (alive) { setSearchError(serverWords(error)); settled(); } });
    return () => {
      alive = false;
      request.abort();
    };
  }, [open, q, turn, asking]);

  useEffect(() => setCursor(0), [q]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [cursor, messageHits]);

  if (!state) return null;

  const bots = rankByName(state.bots.filter((b) => !b.hidden), q);
  // Ctrl+1..9 open the sidebar's first nine bot rows; a phone shows no keys.
  const botNumbers = isPhone() ? [] : sidebarBotIds().slice(0, 9);
  const rooms = rankByName(listedGroups(state.groups), q);
  const hits = listedSearchHits(messageHits ?? [], state.groups);
  const moreRow = Boolean(q && moreHits);
  const activeBot = state.bots.find((bot) => bot.id === state.selectedId);
  const commands: PaletteCommand[] =
    activeBot && [t("palette.openInspector").toLowerCase(), "inspector runtime events protocol debug"].some((name) => name.includes(q))
      ? [
          {
            kind: "command",
            id: "inspector",
            label: t("palette.openInspector"),
            description: t("palette.inspectorDescription", { name: activeBot.name }),
          },
        ]
      : [];
  const entries: PaletteEntry[] = [
    ...bots.map((bot): PaletteEntry => ({ kind: "bot", bot })),
    ...rooms.map((group): PaletteEntry => ({ kind: "room", group })),
    ...commands,
    // message hits only make sense for a typed query; empty = switcher mode
    ...(q ? hits.map((hit): PaletteEntry => ({ kind: "message", hit })) : []),
    ...(moreRow ? [{ kind: "more" } as const] : []),
  ];
  // hits arriving or rows filtering away can strand the cursor past the end
  const selected = entries.length ? Math.min(cursor, entries.length - 1) : 0;

  const showMore = () => {
    const run = searchRun.current;
    setMoreHits(false);
    setSearchError(null);
    api(`/api/search?q=${encodeURIComponent(q)}&limit=100`)
      .then((result: { hits?: SearchHit[] }) => {
        if (searchRun.current === run) setMessageHits(result.hits ?? []);
      })
      .catch((error) => {
        if (searchRun.current !== run) return;
        setSearchError(serverWords(error));
        setMoreHits(true);
      });
  };

  const activate = async (entry: PaletteEntry) => {
    if (entry.kind === "more") return showMore();
    trackFeature("palette.run", { kind: entry.kind === "command" ? "inspector" : entry.kind });
    switchVia("palette");
    if (entry.kind === "command") {
      dispatch({ type: "toggleInspector", open: true });
    } else if (entry.kind === "message") {
      const hit = entry.hit;
      try {
        if (!(await landOnSearchHit(hit, state, dispatch))) return;
      } catch (error) {
        dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } else {
      dispatch({ type: "select", id: entry.kind === "bot" ? entry.bot.id : entry.group.id });
    }
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      // shield the window listeners other modals hang their own Esc on
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(entries.length ? (selected + 1) % entries.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(entries.length ? (selected - 1 + entries.length) % entries.length : 0);
    } else if (e.key === "Enter") {
      // a Korean syllable's confirm-Enter is not a pick
      if (isImeKey(e.nativeEvent)) return;
      // a tabbed-to button presses itself
      if ((e.target as HTMLElement).closest("button")) return;
      e.preventDefault();
      const entry = entries[selected];
      if (entry) void activate(entry);
    }
  };

  // flat cursor across sections; each row needs its absolute index
  const roomOffset = bots.length;
  const commandOffset = bots.length + rooms.length;
  const messageOffset = commandOffset + commands.length;

  const row = (key: string, index: number, onPick: () => void, children: React.ReactNode, twoLine = false) => (
    <button
      key={key}
      data-list-press={key}
      ref={index === selected ? selectedRef : undefined}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer
      // (hits arriving) must not steal the keyboard selection
      onMouseMove={() => setCursor(index)}
      className={cn(
        "flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left",
        twoLine && "flex-col items-stretch gap-0.5",
        index === selected ? "bg-raised" : "hover:bg-raised/50",
      )}
    >
      {children}
    </button>
  );

  return (
    <div
      data-closing={presence.closing || undefined}
      inert={presence.closing}
      className="animate-fade-in fixed inset-0 z-50 flex items-start justify-center bg-black/55 p-6 pt-[14vh] backdrop-blur-[2px]"
      onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
      onKeyDown={onKeyDown}
    >
      <div
        role={presence.closing ? undefined : "dialog"}
        aria-modal={!presence.closing || undefined}
        aria-label={t("palette.aria")}
        className="animate-pop-in flex max-h-[min(480px,70vh)] w-full max-w-[560px] flex-col overflow-hidden rounded-[24px] border border-hairline/50 bg-panel shadow-2xl shadow-black/50"
      >
        <div className="flex items-center gap-3 border-b border-hairline/40 px-4 py-3">
          <Search size={16} className="shrink-0 text-ink-secondary" />
          <input
            ref={inputRef}
            autoFocus
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("palette.search")}
            className="w-full bg-transparent text-[14px] text-ink placeholder:text-ink-secondary focus:outline-none"
          />
          <kbd className={KEY_CHIP}>
            esc
          </kbd>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {entries.length === 0 && !searchError && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">
              {!q ? t("palette.emptyQuery") : messageHits ? t("palette.noMatch", { query }) : t("find.searching")}
            </div>
          )}
          {bots.length > 0 && (
            <div className="px-3 pb-1 pt-1.5 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("palette.bots")}
            </div>
          )}
          {bots.map((bot, i) =>
            row(
              `bot:${bot.id}`,
              i,
              () => void activate({ kind: "bot", bot }),
              <>
                <BotIcon size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{bot.name}</span>
                {bot.title && (
                  <span className="min-w-0 truncate text-[12.5px] text-ink-secondary">{bot.title}</span>
                )}
                {botNumbers.includes(bot.id) && (
                  <kbd className={cn(KEY_CHIP, "-my-1 ml-auto")}>{shortcutLabel("jump", botNumbers.indexOf(bot.id) + 1)}</kbd>
                )}
              </>,
            ),
          )}
          {rooms.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("palette.rooms")}
            </div>
          )}
          {rooms.map((group, i) =>
            row(
              `room:${group.id}`,
              roomOffset + i,
              () => void activate({ kind: "room", group }),
              <>
                <Users size={16} className="shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{group.name}</span>
              </>,
            ),
          )}
          {commands.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("palette.commands")}
            </div>
          )}
          {commands.map((command, i) =>
            row(
              `command:${command.id}`,
              commandOffset + i,
              () => void activate(command),
              <>
                <span className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <Bug size={13} className="shrink-0 text-ink-secondary" />
                  {command.label}
                </span>
                <span className="text-[12.5px] text-ink-secondary">{command.description}</span>
              </>,
              true,
            ),
          )}
          {q && hits.length > 0 && (
            <div className="px-3 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.08em] text-ink-secondary">
              {t("palette.messages")}
            </div>
          )}
          {q &&
            hits.map((hit, i) => {
              const before = hit.snippet.slice(0, hit.matchStart);
              const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
              const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
              return row(
                `msg:${hit.threadId}:${hit.messageId}`,
                messageOffset + i,
                () => void activate({ kind: "message", hit }),
                <>
                  <span className="flex items-center gap-2 truncate text-[13px] font-medium text-ink">
                    <MessageSquare size={13} className="shrink-0 text-ink-secondary" />
                    {hit.name}
                    {hit.task ? <span className="font-normal text-ink-secondary"> · {hit.task}</span> : null}
                  </span>
                  <span className="line-clamp-2 text-[12.5px] text-ink-secondary">
                    {before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}
                  </span>
                </>,
                true,
              );
            })}
          {q && searchError && (
            <div className="px-3 py-2 text-[12.5px] text-danger">
              <div>{t("search.error")}</div>
              <ErrorDetails raw={searchError} />
            </div>
          )}
        </div>
        {moreRow && (
          <button
            type="button"
            ref={selected === entries.length - 1 ? selectedRef : undefined}
            onClick={showMore}
            onMouseMove={() => setCursor(entries.length - 1)}
            className={cn(
              "w-full shrink-0 border-t border-hairline/40 px-5 py-2 text-left text-[12.5px] text-ink-secondary hover:text-ink",
              selected === entries.length - 1 && "bg-raised text-ink",
            )}
          >
            {t("palette.moreMessages")}
          </button>
        )}
      </div>
    </div>
  );
}
