import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type FormEvent, type KeyboardEvent } from "react";
import { Check, Copy, CornerDownLeft, RotateCcw, TerminalSquare, X } from "lucide-react";
import type { Bot } from "@/state/store";
import { api, visibleMessages } from "@/state/store";
import { useI18n, type MessageKey } from "@/lib/i18n";
import { noteTerminalFetching, noteTerminalShown } from "@/lib/cold-open-timing";
import { paintRun, runPaint, type RunPaint } from "@/lib/ansi-palette";
import { serverWords } from "@/lib/server-error-text";
import { isLightBackground } from "@/lib/terminal-appearance";
import { composerEnterIntent } from "@/lib/composer-enter";
import { saveField } from "../../shared/saved-field";
import { restoreComposerDraft, storedDraft, useDraft } from "@/lib/drafts";
import { createTerminalLineTracker } from "@/lib/terminal-input";
import { workerPaneOrder } from "@/lib/terminal-hotkeys";
import { lastViewedPanes } from "@/lib/terminal-panes";
import { latestPaneRun, paneProvider, parseWorkerLabel, rosterChip, workerRuns } from "@/lib/worker-runs";
import type { WorkerActivity } from "@/lib/worker-state";
import { DRAWER_HEADER_LEFT, DRAWER_HEADER_RIGHT } from "@/lib/drawer-button";
import { useSidebarSide } from "@/lib/sidebar-preferences";
import { useIsPhone } from "@/lib/use-phone-swipe";
import { trackScreen } from "@/lib/usage-stats";
import { ErrorDetails } from "./ErrorDetails";
import { WorkerChip, WorkerMark, WorkerRefusal } from "./WorkerRows";

type RemoteTerminalPane = {
  sessionId: string;
  label?: string | null;
  cwd?: string;
  main: boolean;
  exited?: boolean;
  workerActivity?: WorkerActivity;
  workerRecorded?: boolean;
};

type RemoteTerminalSnapshot = {
  screenText?: string;
  screenRuns?: TerminalRun[][];
  recentText?: string;
  state?: "no-terminal";
  sessionId?: string;
  generation?: number;
  cwd?: string;
  exited?: boolean;
  exitCode?: number | null;
  label?: string | null;
  panes?: RemoteTerminalPane[];
};

// Stands in for a closed main, so Open terminal can start it from any device.
const MAIN_TAB = "remote:main";
const MAIN_CLOSED: RemoteTerminalSnapshot = { state: "no-terminal" };

const REFRESH_MS = 1_000;
const SPIN_MS = 500;
const REFRESH_TIMEOUT_MS = 5_000;
// Chromium holds a GET behind an identical one still waiting on headers (its cache lock), so a hung read would stall every later poll.
const READ: RequestInit = { cache: "no-store" };
const SEND_MAY_HAVE_RUN = Symbol("send may have run");

type TerminalKey = "up" | "down" | "enter" | "esc" | "clear";
// Menus and yes/no prompts need keys a phone keyboard does not have.
const TERMINAL_KEY_BUTTONS: Array<{ key: TerminalKey; label?: string; aria?: MessageKey }> = [
  { key: "up", label: "↑", aria: "terminal.keyUp" },
  { key: "down", label: "↓", aria: "terminal.keyDown" },
  { key: "enter", label: "Enter" },
  { key: "esc", label: "Esc" },
  { key: "clear", aria: "terminal.keyClear" },
];

// A phone pops its keyboard on focus, so only a fine pointer takes focus unasked.
function focusInput(input: HTMLTextAreaElement | null) {
  if (!window.matchMedia?.("(pointer: coarse)").matches) input?.focus({ preventScroll: true });
}

// A dropped fetch, a timeout or a bridge 5xx can fail a send the pty already ran.
function sendMayHaveRun(cause: unknown): boolean {
  if (cause instanceof TypeError) return true;
  if (!(cause instanceof Error) || cause.name !== "Error") return true;
  return /unreachable|terminal bridge: HTTP|^50[24] |^Enter was pressed/i.test(serverWords(cause));
}

// TUIs submit on a bare newline, so a multi-line draft goes in as one bracketed paste the server frames.
export function terminalSendInput(line: string): { text: string; paste?: true } {
  return line.includes("\n") ? { text: line, paste: true } : { text: `${line}\n` };
}

export function snapshotText(snapshot: RemoteTerminalSnapshot): string {
  return [snapshot.recentText, snapshot.screenText].filter(Boolean).join("\n\n");
}

function runStyle(run: TerminalRun, paint: RunPaint): CSSProperties {
  const decoration = [run.u && "underline", run.s && "line-through"].filter(Boolean).join(" ");
  return {
    ...paintRun(run, paint),
    fontWeight: run.b ? 600 : undefined,
    fontStyle: run.i ? "italic" : undefined,
    textDecoration: decoration || undefined,
  };
}

export function RemoteTerminalView({
  bot,
  onClose,
  visible,
  paneFocus,
  onPaneOrder,
}: {
  bot: Pick<Bot, "id" | "name"> & Partial<Pick<Bot, "messages" | "activeLeafId" | "hasMore" | "workerPermissions">>;
  onClose: () => void;
  visible: boolean;
  paneFocus?: { sessionId: string | null; workerOnly?: boolean } | null;
  onPaneOrder?: (botId: string, order: string[] | null, pane?: string | null) => void;
}) {
  const { t } = useI18n();
  useEffect(() => { if (visible) trackScreen("remote-terminal"); }, [visible]);
  const workers = useMemo(
    () => workerRuns(visibleMessages({ messages: bot.messages ?? [], activeLeafId: bot.activeLeafId, hasMore: bot.hasMore }), bot.workerPermissions),
    [bot.messages, bot.activeLeafId, bot.hasMore, bot.workerPermissions],
  );
  const sidebarOnRight = useSidebarSide() === "right";
  const [snapshot, setSnapshot] = useState<RemoteTerminalSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // A tapped pane is the first read; waiting for a roster to list it costs a phone a whole extra read.
  const [selectedPane, setSelectedPane] = useState<string | null>(() => paneFocus?.sessionId ?? lastViewedPanes.get(bot.id) ?? null);
  // The pane last typed in, MAIN_TAB for Main since a restart gives it a new id; a closed pane must not hand its line to whichever pane takes the screen.
  const [draftPane, setDraftPane] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState<string | typeof SEND_MAY_HAVE_RUN | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [starting, setStarting] = useState(false);
  const requestRef = useRef(0);
  const appliedRequestRef = useRef(0);
  // Reads in flight, oldest first, from the poll and the Refresh button alike. Closing or switching panes cancels them, since nothing can show them.
  const readsRef = useRef<{ read: AbortController; answering: boolean }[]>([]);
  const outputRef = useRef<HTMLPreElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const pinnedRef = useRef(true);
  const mainRef = useRef<HTMLElement>(null);
  const [paint, setPaint] = useState(() => runPaint(() => ""));
  // A remembered worker that closed while this bot was away opens the chat, not Main.
  const restoringRef = useRef(selectedPane === MAIN_TAB ? null : selectedPane);
  const openingWorker = useRef<string | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const panes = snapshot?.panes ?? [];
  const mainPane = panes.find((pane) => pane.main);
  // A later tap picks its worker in the render that brings it, so the poll's first read is that worker, not the last pane.
  const [tapped, setTapped] = useState(paneFocus);
  if (tapped !== paneFocus) {
    setTapped(paneFocus);
    const id = paneFocus?.sessionId;
    if (paneFocus?.workerOnly && id) {
      setSnapshot(null);
      setSelectedPane(id);
    } else if (id && !panes.some((pane) => pane.sessionId === id && pane.main)) setSelectedPane(id);
  }
  const order: RemoteTerminalPane[] = !panes.length
    ? panes
    : mainPane
      ? [mainPane, ...panes.filter((pane) => pane !== mainPane)]
      : [{ sessionId: MAIN_TAB, main: true, exited: true }, ...panes];
  const fallbackPane = mainPane ? undefined : panes[0]?.sessionId;
  // Main picked before Main started follows the live Main pane.
  const picked = selectedPane === MAIN_TAB && order[0]?.sessionId !== MAIN_TAB ? null : selectedPane;
  const onMainTab = picked === MAIN_TAB;
  const activePaneId = picked ?? mainPane?.sessionId ?? fallbackPane;

  const refresh = useCallback(async () => {
    const request = ++requestRef.current;
    const reads = readsRef.current;
    const entry = { read: new AbortController(), answering: false };
    reads.push(entry);
    // A link that answers nothing holds at most two of the phone's few sockets: a third read cancels the oldest still waiting.
    // A read whose answer has begun is never dropped for this, however long its body takes.
    const waiting = reads.filter((open) => !open.answering);
    if (waiting.length > 2) reads.splice(reads.indexOf(waiting[0]), 1)[0].read.abort();
    const { signal } = entry.read;
    const path = `/api/bots/${encodeURIComponent(bot.id)}/terminal`;
    const targetPane = onMainTab ? undefined : picked ?? fallbackPane;
    const missingWorker = () => {
      openingWorker.current = null;
      lastViewedPanes.set(bot.id, null);
      closeRef.current();
    };
    try {
      const qs = targetPane ? `?sessionId=${encodeURIComponent(targetPane)}` : "";
      noteTerminalFetching(targetPane, mainPane?.sessionId);
      const next = await api(`${path}${qs}`, { ...READ, signal }, () => { entry.answering = true; });
      if (request < appliedRequestRef.current) return;
      // A body cut off mid-read decodes to {}: it holds no frame, so the last one stays.
      if (!Object.keys(next ?? {}).length) return;
      if (targetPane && targetPane === openingWorker.current) {
        const worker = next.panes?.find((pane: RemoteTerminalPane) => pane.sessionId === targetPane && !pane.main);
        if (!worker || worker.exited || next.sessionId !== targetPane || next.exited) return missingWorker();
        openingWorker.current = null;
      }
      appliedRequestRef.current = request;
      restoringRef.current = null;
      setSnapshot(next);
      noteTerminalShown(targetPane, mainPane?.sessionId);
      setError(null);
      setActionError(null);
    } catch (cause) {
      // A read cancelled on close or pane switch has nothing left to show.
      if (signal?.aborted || request < appliedRequestRef.current) return;
      appliedRequestRef.current = request;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (targetPane && /unknown terminal/i.test(serverWords(cause))) {
        if (targetPane === openingWorker.current) return missingWorker();
        setSelectedPane(null);
        if (targetPane === restoringRef.current) {
          restoringRef.current = null;
          lastViewedPanes.set(bot.id, null);
          closeRef.current();
          return;
        }
        // The roster still lists the closed pane, so re-read it or the fallback keeps targeting it.
        try {
          const roster = await api(path, { ...READ, signal });
          if (request < appliedRequestRef.current) return;
          setSnapshot(roster);
          setError(null);
        } catch (retry) {
          if (signal?.aborted || request < appliedRequestRef.current) return;
          setError(retry instanceof Error ? retry.message : String(retry));
        }
        return;
      }
      setError(message);
    } finally {
      // Older reads can only be discarded after this answer, so they free their sockets now.
      const index = reads.indexOf(entry);
      if (index >= 0) for (const older of reads.splice(0, index + 1)) if (older !== entry) older.read.abort();
    }
  }, [bot.id, picked, onMainTab, fallbackPane]);

  // The 1s poll usually beats a tap, so the button spins briefly or it reads as a dud.
  const refreshNow = useCallback(async () => {
    setRefreshing(true);
    setError(null);
    pinnedRef.current = true;
    if (outputRef.current) outputRef.current.scrollTop = outputRef.current.scrollHeight;
    const spin = new Promise<void>((done) => window.setTimeout(done, SPIN_MS));
    // api() has no timeout, so a dropped connection would pin the spinner until TCP gives up
    await Promise.race([refresh(), new Promise<void>((done) => window.setTimeout(done, REFRESH_TIMEOUT_MS))]);
    await spin;
    setRefreshing(false);
  }, [refresh]);

  // A roster can predate a worker the chat lists, so an unlisted tap is a worker; a gone one falls back on its read.
  const focusedRef = useRef<typeof paneFocus>(null);
  useEffect(() => {
    if (!paneFocus || focusedRef.current === paneFocus) return;
    restoringRef.current = null;
    openingWorker.current = paneFocus.workerOnly ? paneFocus.sessionId : null;
    if (paneFocus.workerOnly) {
      focusedRef.current = paneFocus;
      setDraftPane(paneFocus.sessionId);
      return;
    }
    if (paneFocus.sessionId === null) {
      focusedRef.current = paneFocus;
      setSelectedPane(mainPane ? null : MAIN_TAB);
      setDraftPane(mainPane ? MAIN_TAB : null);
      return;
    }
    if (!panes.length) return;
    const main = panes.some((pane) => pane.main && pane.sessionId === paneFocus.sessionId);
    focusedRef.current = paneFocus;
    setSelectedPane(main ? null : paneFocus.sessionId);
    setDraftPane(main ? MAIN_TAB : paneFocus.sessionId);
  }, [paneFocus, panes]);

  useEffect(() => {
    lastViewedPanes.set(bot.id, selectedPane);
  }, [bot.id, selectedPane]);

  useEffect(() => {
    if (!visible) return;
    let timer = 0;
    let live = true;
    // The next tick waits for this read, so a slow link never stacks them; a dropped one holds the poll only until the timeout.
    // A read still arriving then runs on and paints: cancelling it would drop a frame that is on its way.
    const tick = async () => {
      // A read counts as someone looking, so a page nobody sees makes none.
      if (document.visibilityState !== "hidden") await Promise.race([refresh(), new Promise<void>((done) => window.setTimeout(done, REFRESH_TIMEOUT_MS))]);
      if (live) timer = window.setTimeout(tick, REFRESH_MS);
    };
    void tick();
    return () => {
      live = false;
      window.clearTimeout(timer);
      appliedRequestRef.current = ++requestRef.current;
      for (const { read } of readsRef.current.splice(0)) read.abort();
    };
  }, [visible, refresh]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1_500);
    return () => window.clearTimeout(timer);
  }, [copied]);

  // A pane pick selects before its snapshot lands; the old pane's screen and credentials must not stand in.
  const inSync = !activePaneId || !snapshot?.sessionId || snapshot.sessionId === activePaneId;
  const shown = onMainTab ? MAIN_CLOSED : inSync ? snapshot : null;
  const noTerminal = shown?.state === "no-terminal";
  const text = shown && !noTerminal ? snapshotText(shown).replace(/(?:\r?\n[^\S\r\n]*)+$/, "") : "";
  const screenRuns = shown?.screenRuns?.slice(0, Math.max(1, shown.screenRuns.findLastIndex((row) => row.some((run) => run.t.trim())) + 1));
  const canType = !!shown?.sessionId && shown.generation !== undefined && !noTerminal && !shown.exited;
  const shownPane = shown?.sessionId && shown.sessionId === mainPane?.sessionId ? MAIN_TAB : shown?.sessionId ?? null;
  // Each pane keeps its own unsent line, so leaving the chat or picking another pane loses nothing.
  const draftKey = (pane: string | null) => `terminal:${bot.id}:${pane ?? ""}`;
  const stranded = draftPane !== null && draftPane !== shownPane && draftPane !== MAIN_TAB
    && !panes.some((pane) => pane.sessionId === draftPane) && storedDraft(draftKey(draftPane)) !== "";
  const boxKey = draftKey(stranded ? draftPane : shownPane);
  const [draft, setDraft] = useDraft(boxKey);
  const box = useRef({ key: boxKey, text: draft, set: setDraft });
  box.current = { key: boxKey, text: draft, set: setDraft };
  // A closed pane's line goes to the pane picked for it when that pane has none of its own.
  const draftTo = (next: string | null) => {
    if (stranded && next !== null && !storedDraft(draftKey(next))) {
      restoreComposerDraft(draftKey(next), { text: draft, attachments: [] });
      setDraft("");
    }
    if (next !== null || !stranded) setDraftPane(next);
  };

  useLayoutEffect(() => {
    const el = outputRef.current;
    if (el && pinnedRef.current) el.scrollTop = el.scrollHeight;
  }, [text]);

  useLayoutEffect(() => {
    const el = mainRef.current;
    if (!el) return;
    const root = document.documentElement;
    const read = () => {
      // The portal's layout effect can run before the overlay attaches it.
      const attached = el.isConnected;
      const css = getComputedStyle(attached ? el : root);
      const next = runPaint((name) => css.getPropertyValue(`--color-${name}`).trim());
      setPaint(attached || css.colorScheme === "light" || isLightBackground(next.background) ? next : runPaint(() => ""));
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ["data-skin"] });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (visible && canType) focusInput(inputRef.current);
  }, [visible, canType]);

  useEffect(() => {
    const el = outputRef.current;
    if (!el) return;
    // the phone keyboard shrinks the output; keep the prompt line in view
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [noTerminal]);

  useLayoutEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [draft, canType]);

  const onInputKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const touch = window.matchMedia?.("(pointer: coarse)").matches;
    const enter = composerEnterIntent(event, { composing: event.nativeEvent.isComposing, justEnded: false, touch });
    if (enter !== "send" && enter !== "send-after") return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  };

  const post = async (input: ReturnType<typeof terminalSendInput> | { key: TerminalKey }) => {
    if (sending || !canType || !shown?.sessionId || shown.generation === undefined) return;
    if (!("key" in input) && stranded) return;
    const line = draft;
    const lineKey = boxKey;
    const sessionId = shown.sessionId;
    const submitted = !("key" in input) && panes.some((pane) => pane.sessionId === sessionId && !pane.main) && createTerminalLineTracker()(`${input.text}${input.paste ? "\n" : ""}`);
    const afterMessageId = submitted ? latestPaneRun(workers, sessionId)?.messageIds.at(-1) : undefined;
    const typedAt = Date.now();
    focusInput(inputRef.current);
    setSending(true);
    setSendError(null);
    try {
      const next: RemoteTerminalSnapshot = await api(`/api/bots/${encodeURIComponent(bot.id)}/terminal/send`, {
        method: "POST",
        body: JSON.stringify({ sessionId: shown.sessionId, generation: shown.generation, ...input }),
      });
      if (submitted) void api(`/api/bots/${encodeURIComponent(bot.id)}/terminal/resume`, {
        method: "POST", body: JSON.stringify({ sessionId, afterMessageId, submittedAgo: Date.now() - typedAt }),
      }).catch(() => {});
      appliedRequestRef.current = ++requestRef.current;
      pinnedRef.current = true;
      setSnapshot(next);
      if (!("key" in input)) {
        if (box.current.key !== lineKey) {
          if (storedDraft(lineKey) === line) restoreComposerDraft(lineKey, { text: "", attachments: [] });
        } else if (box.current.text === line) box.current.set("");
      }
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      const mayHaveRun = sendMayHaveRun(cause);
      setSendError(mayHaveRun ? SEND_MAY_HAVE_RUN : message);
      if (mayHaveRun || /stale|question opened/i.test(serverWords(cause))) void refresh();
    } finally {
      setSending(false);
    }
  };
  // The host starts the same main shell its own panel would open.
  const start = async () => {
    const leaving = saveField(() => box.current.text);
    setStarting(true);
    setError(null);
    setActionError(null);
    try {
      const next: RemoteTerminalSnapshot = await api(`/api/bots/${encodeURIComponent(bot.id)}/terminal/start`, { method: "POST" });
      appliedRequestRef.current = ++requestRef.current;
      pinnedRef.current = true;
      setSelectedPane(null);
      leaving.settle(() => draftTo(next.sessionId ? MAIN_TAB : null));
      setSnapshot(next);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setStarting(false);
    }
  };
  const send = (event: FormEvent) => {
    event.preventDefault();
    void post(terminalSendInput(draft));
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch (cause) {
      setActionError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const buttonClass =
    "flex min-h-11 min-w-11 shrink-0 items-center justify-center gap-1.5 rounded-md px-3 text-[13px] max-md:min-h-10 max-md:min-w-10 max-md:px-2 text-ink-secondary hover:bg-raised hover:text-ink disabled:opacity-50";
  const phone = useIsPhone();
  const status = noTerminal ? t("terminal.noSession") : shown?.exited ? t("terminal.exited") : "";
  const exitDetail = !noTerminal && shown?.exited ? `Exit code ${shown.exitCode ?? "?"}` : undefined;
  // A phone keeps the title on one line with room for the name; only the folder drops, never the exit/no-session status.
  const detail = [phone ? "" : shown?.cwd, status].filter(Boolean).join(" · ");
  const chip = rosterChip(workers, panes.filter((pane) => !pane.main));
  const paneOrder = workerPaneOrder(panes, workers);
  useLayoutEffect(() => {
    if (!visible) return;
    onPaneOrder?.(bot.id, paneOrder, onMainTab ? null : activePaneId);
    return () => onPaneOrder?.(bot.id, null);
  }, [bot.id, visible, onPaneOrder, paneOrder, onMainTab, activePaneId]);
  const watched = onMainTab ? undefined : panes.find((pane) => pane.sessionId === activePaneId && !pane.main);
  const watchedName = watched ? parseWorkerLabel(watched.label).nick ?? watched.sessionId.slice(0, 8) : bot.name;
  const pc = phone && watched ? latestPaneRun(workers, watched.sessionId)?.pc : undefined;
  const pick = (sessionId: string | null) => {
    openingWorker.current = null;
    setSelectedPane(sessionId);
    draftTo(sessionId === MAIN_TAB ? null : sessionId ?? (mainPane ? MAIN_TAB : null));
    focusInput(inputRef.current);
  };

  return (
    <main ref={mainRef} className="flex min-h-0 min-w-0 flex-1 flex-col bg-inset text-ink" aria-label={t("terminal.title")}>
      <header className={`@container/chathead flex shrink-0 items-center gap-2 border-b border-hairline bg-panel px-2 py-2 max-md:gap-0.5 md:pl-5 ${sidebarOnRight ? DRAWER_HEADER_RIGHT : DRAWER_HEADER_LEFT}`}>
        <TerminalSquare size={16} className="shrink-0 text-accent-text" />
        <div className="min-w-0 flex-1 max-md:px-1">
          <h1 className="truncate text-[13px] font-medium"><span className="max-md:hidden">{t("terminal.title")} </span><span className="text-ink-secondary max-md:text-ink"><span className="max-md:hidden">/ </span>{watched && <WorkerMark compact provider={paneProvider(workers, watched.sessionId, watched.label)} />}{watchedName}</span></h1>
          {pc ? <p className="truncate text-[12px] leading-4 text-ink-secondary">{[pc, status].filter(Boolean).join(" · ")}</p>
            : (!phone || detail) && <p className="truncate font-mono text-[11px] text-ink-secondary">{detail}</p>}
          <ErrorDetails raw={exitDetail} />
        </div>
        {/* A docked terminal hides without the close broadcast, which would also shut the Workers pane taking its spot. */}
        <WorkerChip
          key={String(visible)}
          name={bot.name}
          {...chip}
          onOpenTerminalPane={pick}
          onOpenTerminal={() => pick(mainPane ? null : MAIN_TAB)}
          hotkeyOf={(sessionId) => {
            const index = sessionId === null ? -1 : paneOrder.indexOf(sessionId);
            return index >= 0 && index < 9 ? index + 1 : undefined;
          }}
        />
        <button type="button" onClick={() => void refreshNow()} disabled={refreshing} aria-label={t("terminal.refresh")} className={buttonClass}>
          <RotateCcw size={16} className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined} /> <span className="max-sm:sr-only">{t("terminal.refresh")}</span>
        </button>
        <button type="button" onClick={() => void copy()} disabled={!text} aria-label={t("terminal.copy")} className={buttonClass}>
          {copied ? <Check size={16} /> : <Copy size={16} />} <span className="max-sm:sr-only">{t("terminal.copy")}</span>
        </button>
        <button type="button" onClick={onClose} aria-label={t("terminal.close")} className={buttonClass}>
          <X size={18} />
        </button>
      </header>
      <WorkerRefusal activity={watched?.workerActivity} />
      {(actionError || error) && <p role="alert" className="shrink-0 border-b border-hairline px-4 py-2 text-[12px] text-ink-secondary">{actionError ? `${t("terminal.unavailable")}: ${actionError}` : t("errors.shell")}</p>}
      {noTerminal ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center text-[13px] text-ink-secondary">
          <p>{t("terminal.workersEmpty", { name: bot.name })}</p>
          <button
            type="button"
            onClick={() => void start()}
            disabled={starting}
            aria-busy={starting}
            className="flex min-h-11 items-center justify-center gap-1.5 rounded-md border border-hairline bg-panel px-4 text-[13px] text-ink hover:bg-raised disabled:opacity-50"
          >
            <TerminalSquare size={16} /> {t("terminal.open")}
          </button>
        </div>
      ) : (
        <pre
          ref={outputRef}
          onScroll={(event) => {
            const el = event.currentTarget;
            pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 32;
          }}
          onClick={() => {
            // Focusing the input would drop a drag selection before it is copied.
            if (!window.getSelection()?.toString()) focusInput(inputRef.current);
          }}
          className="orbit-remote-terminal min-h-0 flex-1 overflow-auto overscroll-contain whitespace-pre p-4 text-[12px] leading-relaxed select-text"
        >
          {screenRuns ? (
            <>
              {shown?.recentText && `${shown.recentText}\n\n`}
              {screenRuns.map((row, y) => (
                <Fragment key={y}>
                  {y > 0 && "\n"}
                  {row.map((run, x) => (
                    <span key={x} style={runStyle(run, paint)}>
                      {run.t}
                    </span>
                  ))}
                </Fragment>
              ))}
            </>
          ) : (
            text
          )}
        </pre>
      )}
      {canType && (
        <form onSubmit={send} aria-busy={sending} className="shrink-0 border-t border-hairline bg-panel px-3 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
          <div role="group" aria-label={t("terminal.keys")} className="flex gap-1.5 pb-2">
            {TERMINAL_KEY_BUTTONS.map(({ key, label, aria }) => (
              <button
                key={key}
                type="button"
                disabled={sending}
                onClick={() => void post({ key })}
                onMouseDown={(event) => event.preventDefault()}
                aria-label={aria ? t(aria) : undefined}
                className="flex min-h-9 min-w-11 items-center justify-center rounded-md border border-hairline bg-inset px-3 font-mono text-[13px] text-ink-secondary hover:text-ink disabled:opacity-50"
              >
                {label ?? (aria && t(aria))}
              </button>
            ))}
          </div>
          <div className="flex items-end gap-2">
            <textarea
              ref={inputRef}
              rows={1}
              value={draft}
              onChange={(event) => {
                if (!stranded) setDraftPane(shownPane);
                setDraft(event.target.value);
              }}
              placeholder={t("terminal.inputPlaceholder")}
              aria-label={t("terminal.inputPlaceholder")}
              onKeyDown={onInputKeyDown}
              enterKeyHint="enter"
              autoCapitalize="off"
              autoCorrect="off"
              autoComplete="off"
              spellCheck={false}
              className="max-h-[140px] min-h-11 min-w-0 flex-1 resize-none overflow-y-auto rounded-[22px] border border-hairline bg-inset px-4 py-[9px] font-mono text-[16px] leading-6 text-ink placeholder:font-sans placeholder:text-ink-secondary focus:border-accent-text focus:outline-none"
            />
            <button
              type="submit"
              disabled={sending || stranded}
              aria-label={t("terminal.send")}
              onMouseDown={(event) => event.preventDefault()}
              className="flex size-11 shrink-0 items-center justify-center rounded-full bg-accent text-accent-ink hover:brightness-110 disabled:opacity-50"
            >
              <CornerDownLeft size={18} />
            </button>
          </div>
          {sendError && <p role="status" className="break-words px-4 pt-1.5 text-[12px] text-ink-secondary">{sendError === SEND_MAY_HAVE_RUN ? t("terminal.sendMayHaveRun") : `${t("terminal.sendFailed")}: ${sendError}`}</p>}
        </form>
      )}
    </main>
  );
}
