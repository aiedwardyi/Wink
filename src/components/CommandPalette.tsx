// ⌘K switcher: bots and rooms from local state, transcript hits from
// /api/search. Self-contained — owns its open state and its global chord,
// so App.tsx only mounts it.
import { useEffect, useRef, useState } from "react";
import { Bot as BotIcon, Bug, MessageSquare, Search, Users } from "lucide-react";
import { useStoreDispatch, useStoreSelect, useStoreSource, type Bot, type Group } from "@/state/store";
import { rankByName } from "@/lib/palette-rank";
import { listedGroups, listedSearchHits } from "@/lib/sidebar-order";
import { cn } from "@/lib/cn";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { focusComposer } from "@/lib/focus-composer";
import { useI18n } from "@/lib/i18n";
import { usePresence } from "@/lib/use-presence";
import { switchVia, trackFeature, trackScreen } from "@/lib/usage-stats";
import { isPhone } from "@/lib/phone-swipe";
import { KEY_CHIP, shortcutLabel, shortcutLetter, sidebarBotIds } from "@/lib/shortcuts";
import { isImeKey } from "@/lib/composer-enter";
import { useMessageSearch } from "@/lib/use-message-search";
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

const TOP: { key?: string; index: number } = { index: 0 };
const keyOf = (entry: PaletteEntry) =>
  entry.kind === "bot" ? `bot:${entry.bot.id}`
  : entry.kind === "room" ? `room:${entry.group.id}`
  : entry.kind === "command" ? `command:${entry.id}`
  : entry.kind === "message" ? `msg:${entry.hit.threadId}:${entry.hit.messageId}`
  : "more";

export function CommandPalette({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const { t } = useI18n();
  const dispatch = useStoreDispatch();
  const { subscribe } = useStoreSource();
  const [open, setOpen] = useState(false);
  const presence = usePresence(open);
  const state = useStoreSelect((store) => (presence.mounted ? store : null));
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(TOP);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && shortcutLetter(e, "palette") && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        setOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => { onOpenChange?.(open); }, [onOpenChange, open]);
  useEffect(() => {
    if (!open) return;
    trackScreen("palette");
    const previous = document.activeElement;
    const panel = inputRef.current?.closest('[role="dialog"]');
    setQuery("");
    setCursor(TOP);
    inputRef.current?.focus();
    const close = () => setOpen(false);
    const off = subscribe((_, action) => { if (action?.type === "select" && !action.searchLanding) close(); });
    window.addEventListener("orbit:close-palette", close);
    return () => {
      off();
      window.removeEventListener("orbit:close-palette", close);
      if (document.activeElement !== document.body && !panel?.contains(document.activeElement)) return;
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
      else if (previous?.matches("[data-orbit-composer], [data-team-room] textarea")) focusComposer();
    };
  }, [open, subscribe]);

  const q = query.trim().toLowerCase();

  const { hits: messageHits, error: searchError, more: moreHits, showMore } = useMessageSearch(open ? q : "", 12);

  useEffect(() => setCursor(TOP), [q]);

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
  const keys = entries.map(keyOf);
  const found = cursor.key === undefined ? -1 : keys.indexOf(cursor.key);
  const selected = found < 0 ? Math.max(0, Math.min(cursor.index, entries.length - 1)) : found;
  const mark = (index: number) => {
    if (keys[index] !== cursor.key || index !== cursor.index) setCursor({ key: keys[index], index });
  };
  // the row for more leaves its place to the first match it brings
  if (entries.length && (cursor.key !== "more" || cursor.index < entries.length)) mark(selected);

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
    } else if (e.key === "Tab") {
      const stops = e.currentTarget.querySelectorAll<HTMLElement>("input, button, summary");
      const last = stops[stops.length - 1];
      if (e.target !== (e.shiftKey ? inputRef.current : last)) return;
      e.preventDefault();
      (e.shiftKey ? last : inputRef.current)?.focus();
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      if (entries.length) mark((selected + 1) % entries.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (entries.length) mark((selected - 1 + entries.length) % entries.length);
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

  const row = (index: number, children: React.ReactNode, twoLine = false) => (
    <button
      key={keys[index]}
      data-list-press={keys[index]}
      ref={index === selected ? selectedRef : undefined}
      onClick={() => void activate(entries[index]!)}
      // mousemove, not mouseenter: rows shifting under a resting pointer
      // (hits arriving) must not steal the keyboard selection
      onMouseMove={() => mark(index)}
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
              i,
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
              roomOffset + i,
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
              commandOffset + i,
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
                messageOffset + i,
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
            onClick={() => {
              inputRef.current?.focus();
              mark(entries.length - 1);
              showMore();
            }}
            onMouseMove={() => mark(entries.length - 1)}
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
