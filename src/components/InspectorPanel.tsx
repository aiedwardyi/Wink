// The raw event inspector: what a thread's turns actually looked like on
// the wire, for the moment a bot misbehaves and the chat view can't say
// why. Two lenses over the same thread:
//
//   Events — the harness's normalized RuntimeEvent stream: turns, tool
//            items, requests, token usage, errors. Follows live over SSE.
//   Raw    — the provider's own protocol messages, verbatim (the native
//            tee). Read from disk; refreshed when a turn settles.
//
// Nothing here is captured for the panel's sake — both logs already exist
// under ~/.orbit (server/harness/bus.ts, server/drivers/native.ts).
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { Bug, ChevronDown, RefreshCw, X } from "lucide-react";
import { useStoreDispatch, type Bot } from "@/state/store";
import { cn } from "@/lib/cn";
import { useI18n } from "@/lib/i18n";
import { addEntry, EMPTY_LANE, formatTime, laneOf, type InspectorPage, type InspectorRow, type RowLane } from "@/lib/inspector";
import { openLiveEvents } from "@/lib/live-events";
import type { RuntimeEvent } from "../../server/contracts.ts";
import { revealOnOpen } from "@/lib/reveal-on-open";
import { Fold } from "./Fold";

type Lens = "events" | "raw";
type Log = { runtime: RowLane; native: RowLane; total: InspectorPage["total"] };

export function InspectorPanel({ bot, closing = false }: { bot: Bot; closing?: boolean }) {
  const dispatch = useStoreDispatch();
  const { t } = useI18n();
  const threadId = bot.threadId;
  const [lens, setLens] = useState<Lens>("events");
  const [page, setPage] = useState<Log | null>(null);
  const log = useRef<Log | null>(null);
  const seen = useRef(new Set<string>());
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const panelRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const restoreFocusOnUnmount = useRef(false);
  const loadAbort = useRef<AbortController | null>(null);
  const managedRefresh = useRef<() => void>(() => {});

  const show = useCallback((next: Log | null) => {
    log.current = next;
    setPage(next);
  }, []);

  const load = useCallback(async (): Promise<boolean> => {
    loadAbort.current?.abort();
    const controller = new AbortController();
    loadAbort.current = controller;
    try {
      const res = await fetch(`/api/threads/${threadId}/events?limit=400`, { signal: controller.signal });
      if (!res.ok) throw new Error(`${res.status}`);
      // SAFETY: this same-version renderer calls the harness's typed
      // inspector endpoint; malformed transport data is handled by catch.
      const next = (await res.json()) as InspectorPage;
      if (controller.signal.aborted) return false;
      const runtime = next.entries.filter((entry) => entry.kind === "runtime");
      seen.current = new Set(runtime.map((entry) => entry.data.eventId));
      show({
        runtime: laneOf(runtime, log.current?.runtime),
        native: laneOf(next.entries.filter((entry) => entry.kind === "native"), log.current?.native),
        total: next.total,
      });
      setError(null);
      return true;
    } catch (e) {
      if (controller.signal.aborted) return false;
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      if (loadAbort.current === controller) loadAbort.current = null;
    }
  }, [threadId, show]);

  // a fresh page on open / thread change
  useEffect(() => {
    show(null);
    seen.current = new Set();
    setExpanded(new Set());
    stickToBottom.current = true;
    return () => loadAbort.current?.abort();
  }, [load, show]);

  // history from disk, then live: append this thread's runtime events as they
  // stream, and re-read the disk when a turn settles so the native tee (not on
  // the SSE) catches up. Own EventSource on purpose: the store folds runtime events into
  // chat state and does not re-emit them.
  useEffect(() => {
    let alive = true;
    let settle: ReturnType<typeof setTimeout> | null = null;
    let refreshGeneration = 0;
    let refreshing = false;
    const pendingRuntime: RuntimeEvent[] = [];

    const appendRuntime = (runtime: RuntimeEvent) => {
      // A disk refresh and replay can overlap. eventId is canonical, so a
      // replayed entry already present in the snapshot is an exact no-op.
      if (seen.current.has(runtime.eventId)) return;
      seen.current.add(runtime.eventId);
      const { runtime: lane, native, total } = log.current ?? { runtime: EMPTY_LANE, native: EMPTY_LANE, total: { runtime: 0, native: 0 } };
      show({
        runtime: addEntry(lane, { kind: "runtime", at: runtime.createdAt, data: runtime }),
        native,
        total: { ...total, runtime: total.runtime + 1 },
      });
    };

    const flushPendingRuntime = () => {
      for (const runtime of pendingRuntime.splice(0)) appendRuntime(runtime);
    };

    const refresh = async (flushLiveOnFailure: boolean): Promise<boolean> => {
      const generation = ++refreshGeneration;
      refreshing = true;
      const loaded = await load();
      // A later refresh aborts the earlier fetch. Only its completion owns
      // the buffered live tail, otherwise the earlier finally can flush
      // frames immediately before the newer snapshot overwrites them.
      if (!alive || generation !== refreshGeneration) return false;
      refreshing = false;
      // An ordinary Reload keeps the previous page when its fetch fails, so
      // live frames buffered during that request still belong on that page.
      // A replacement snapshot must not expose them: its caller will close
      // and replay the stream from the last acknowledged cursor instead.
      if (!loaded) {
        if (flushLiveOnFailure) flushPendingRuntime();
        return false;
      }
      flushPendingRuntime();
      return true;
    };
    const requestRefresh = () => void refresh(true);
    const refreshFromSnapshot = (): Promise<boolean> => {
      // A refused resume starts a new stream generation. Frames retained by
      // an earlier failed refresh will be present in the new disk snapshot or
      // replayed again, so do not carry them across the generation boundary.
      pendingRuntime.splice(0);
      return refresh(false);
    };
    managedRefresh.current = requestRefresh;

    const stopLive = openLiveEvents({
      screens: false,
      onSnapshotRequired: refreshFromSnapshot,
      onFrame: (frame) => {
        if (frame.kind !== "runtime") return;
        const event = frame.event;
        if (!event || Array.isArray(event) || Object(event) !== event) return;
        // SAFETY: runtime stream frames are produced from the typed harness
        // bus; this guard rejects non-object transport corruption.
        const runtime = event as RuntimeEvent;
        if (runtime.threadId !== threadId) return;
        if (refreshing) pendingRuntime.push(runtime);
        else appendRuntime(runtime);
        if (runtime.type === "turn.completed" || runtime.type === "runtime.error") {
          if (settle) clearTimeout(settle);
          settle = setTimeout(requestRefresh, 400);
        }
      },
    });
    requestRefresh();
    return () => {
      alive = false;
      if (managedRefresh.current === requestRefresh) managedRefresh.current = () => {};
      stopLive();
      if (settle) clearTimeout(settle);
    };
  }, [threadId, load, show]);

  const lane = (lens === "raw" ? page?.native : page?.runtime) ?? EMPTY_LANE;

  // follow the tail unless the user has scrolled up to read
  useEffect(() => {
    const el = listRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [page?.runtime.count, page?.native.count, lane.blocks, lens]);
  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
  };

  const toggle = useCallback((key: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    }), []);

  const shown = lane.count;
  const total = lens === "raw" ? (page?.total.native ?? 0) : (page?.total.runtime ?? 0);
  const closeInspector = () => {
    restoreFocusOnUnmount.current = true;
    dispatch({ type: "toggleInspector", open: false });
  };

  useEffect(() => {
    if (closing) return;
    restoreFocusOnUnmount.current = false;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const target = event.target instanceof Element ? event.target : null;
      if (target?.closest('[role="dialog"][aria-modal="true"]')) return;
      if (document.querySelector("[data-model-picker-content]")) return;
      event.preventDefault();
      restoreFocusOnUnmount.current = true;
      dispatch({ type: "toggleInspector", open: false });
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => {
      window.removeEventListener("keydown", closeOnEscape);
      if (!restoreFocusOnUnmount.current) return;
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (active !== document.body && !panelRef.current?.contains(active)) return;
        const target = previousFocus && previousFocus !== document.body && previousFocus.isConnected
          ? previousFocus
          : document.querySelector<HTMLElement>("[data-orbit-composer]:not(:disabled)") ??
            document.querySelector<HTMLElement>("[data-orbit-chat-focus-fallback]");
        target?.focus();
      });
    };
  }, [closing, dispatch]);

  return (
    <aside ref={panelRef} data-side-panel="" data-closing={closing || undefined} inert={closing} className="max-md:animate-panel-in md:animate-panel-slide md:*:animate-fade-in flex h-full w-[460px] shrink-0 flex-col border-l border-hairline/40 bg-panel md:data-closing:relative md:data-closing:z-20 md:data-closing:-ml-[460px] max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-30 max-md:w-full">
      <div className="flex items-center justify-between px-4 py-3">
        <span className="flex items-center gap-2 text-[15px] font-semibold text-ink">
          <Bug size={16} className="text-ink-secondary" /> {t("inspector.title")}
        </span>
        <button
          onClick={closeInspector}
          aria-label={t("inspector.close")}
          title={t("inspector.close")}
          className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink"
        >
          <X size={18} />
        </button>
      </div>

      <div className="flex items-center gap-2 border-b border-hairline/40 px-4 pb-3">
        <div className="flex rounded-lg bg-inset p-0.5">
          {(["events", "raw"] as const).map((l) => (
            <button
              key={l}
              onClick={() => setLens(l)}
              className={cn(
                "rounded-[max(0px,calc(var(--radius-lg)_-_2px))] px-2.5 py-1 text-[12px] font-medium capitalize",
                lens === l ? "bg-raised text-ink" : "text-ink-secondary hover:text-ink",
              )}
            >
              {t(`inspector.${l}`)}
            </button>
          ))}
        </div>
        <span className="ml-auto text-[11px] text-ink-secondary">
          {page ? (shown < total ? t("inspector.last", { count: shown, total }) : t("inspector.entries", { count: shown })) : t("inspector.loading")}
        </span>
        <button onClick={() => managedRefresh.current()} className="rounded-md p-1 text-ink-secondary hover:bg-raised hover:text-ink" title={t("inspector.reload")}>
          <RefreshCw size={14} />
        </button>
      </div>

      <div ref={listRef} onScroll={onScroll} className="min-h-0 flex-1 overflow-y-auto font-mono text-[11.5px]">
        {error && <div className="px-4 py-3 text-danger">{t("inspector.loadFailed", { error })}</div>}
        {page && !lane.count && !error && (
          <div className="px-4 py-6 text-ink-secondary">
            {t(lens === "raw" ? "inspector.noRaw" : "inspector.noEvents")}
          </div>
        )}
        {lane.blocks.map((block) => <Rows key={block.key} rows={block.rows} expanded={expanded} onToggle={toggle} />)}
      </div>
    </aside>
  );
}

const Rows = memo(function Rows({ rows, expanded, onToggle }: { rows: InspectorRow[]; expanded: ReadonlySet<string>; onToggle: (key: string) => void }) {
  // The wrapper lets the browser lay out this block alone, not every row.
  return <div>{rows.map((row) => <Row key={row.key} row={row} open={expanded.has(row.key)} onToggle={onToggle} />)}</div>;
});

/** Written out only while its fold is mounted. */
const RowText = ({ data }: { data: unknown }) => JSON.stringify(data, null, 2);

const Row = memo(function Row({ row, open, onToggle }: { row: InspectorRow; open: boolean; onToggle: (key: string) => void }) {
  const data = useRef<HTMLPreElement>(null);
  return (
    <div
      className={cn(
        "border-b border-hairline/20",
        row.tone === "boundary" && "bg-raised/40",
        row.tone === "error" && "bg-danger/10",
      )}
    >
      <button onClick={() => onToggle(row.key)} className="flex w-full items-start gap-2 px-3 py-1.5 text-left hover:bg-raised/50">
        <span className="mt-[1px] shrink-0 text-ink-secondary"><ChevronDown size={12} className={cn("transition-transform", open && "rotate-180")} /></span>
        <span className="shrink-0 tabular-nums text-ink-secondary">{formatTime(row.at)}</span>
        <span
          className={cn(
            "shrink-0 rounded px-1 text-[10.5px]",
            row.kind === "native" ? "bg-accent/15 text-accent" : row.tone === "error" ? "bg-danger/20 text-danger" : "bg-inset text-ink-secondary",
          )}
        >
          {row.tag}
          {row.count > 1 ? ` ×${row.count}` : ""}
        </span>
        <span className={cn("min-w-0 flex-1 truncate", row.tone === "error" ? "text-danger" : "text-ink")}>{row.summary}</span>
      </button>
      <Fold open={open} onOpened={() => revealOnOpen(data.current)}>
        <pre ref={data} className="max-h-[50vh] overflow-auto whitespace-pre-wrap break-all border-t border-hairline/20 bg-app px-3 py-2 text-[11px] leading-relaxed text-ink">
          <RowText data={row.data} />
        </pre>
      </Fold>
    </div>
  );
});
