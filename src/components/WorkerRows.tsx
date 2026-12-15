import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Bot, Check, ChevronDown, ScrollText, TerminalSquare, Users, X } from "lucide-react";

import { HelperChat } from "./HelperChat";
import { showWorkers, useWorkerChild } from "@/lib/show-pane";
import { cn } from "@/lib/cn";
import { useI18n, type Translate } from "@/lib/i18n";
import { chipEffortLabel, chipEffortShortLabel, modelChipText, modelFamilyAccent } from "@/lib/model-chip";
import { NOTE_STATUS_KEY, noteText } from "@/lib/pane-note";
import { lateReportText } from "@/lib/late-report";
import { isPhone, PHONE_QUERY, PHONE_SHEET_MAX } from "@/lib/phone-swipe";
import { useBackLayer } from "@/lib/use-back-layer";
import { useIsPhone, useSheetSwipe } from "@/lib/use-phone-swipe";
import { usePresence } from "@/lib/use-presence";
import { shownModelSelection, type Bot as DirectoryBot, type Message } from "@/state/store";
import type { PaneNote } from "../../shared/pane-note";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import { sameModelSelection } from "../../shared/model-selection";
import { roomBotPc, roomBotReachable, type GroupJob, type GroupJobState, type GroupJobsInput, type GroupJobsSource, type JobBot, workerJobs } from "@/lib/group-jobs";
import { termElapsed } from "@/lib/terminal-skin";
import { listedRuns, listedSessionId, workerAnchors, type WorkerRun, type WorkerShownState } from "@/lib/worker-runs";
import { finishedWorker } from "@/lib/worker-state";
import { openWorkerCount } from "@/lib/worker-status";
import { BotAvatar, InitialsAvatar, profileInitials, RoomBotAvatar, type BotAvatarProps } from "./Avatar";
import { compactSidebarModelLabel } from "./BotModelLine";
import { DEMO_CHIP } from "@/lib/chip-style";
import { ErrorDetails } from "./ErrorDetails";
import { ProviderBrandMark } from "./ProviderIcons";
import { Fold } from "./Fold";
import { RoomPicture } from "./RoomPicture";
import { MENU_CLASS } from "./MessageMenu";
import { trackScreen } from "@/lib/usage-stats";
import { shortcutLabel } from "@/lib/shortcuts";

// `ink` is the number on a count badge filled with `dot`. "" only where a .bg-x rule in styles.css already sets the color (it beats a text-x utility): bg-accent and bg-danger.
export const WORKER_STATUS = {
  starting: { key: "workers.starting", text: "text-ink-secondary", dot: "bg-ink-secondary", ink: "text-app" },
  unknown: { key: "workers.unknown", text: "text-ink-secondary", dot: "bg-ink-secondary", ink: "text-app" },
  helpers: { key: "workers.helpers", text: "text-warning", dot: "bg-warning", ink: "text-app" },
  blocked: { key: "workers.blocked", text: "text-warning", dot: "bg-warning", ink: "text-app" },
  working: { key: "workers.working", text: "text-accent", dot: "bg-accent", ink: "" },
  waiting: { key: "workers.waiting", text: "text-warning", dot: "bg-warning", ink: "text-app" },
  failed: { key: "workers.failed", text: "text-danger", dot: "bg-danger", ink: "" },
  done: { key: "workers.done", text: "text-success", dot: "bg-success", ink: "text-app" },
  ended: { key: "workers.ended", text: "text-ink-secondary", dot: "bg-ink-secondary", ink: "text-app" },
} as const satisfies Record<WorkerShownState, { key: string; text: string; dot: string; ink: string }>;

export type ShownRun = { run: WorkerRun; state: WorkerShownState };

export function useWorkerRows(workers: ShownRun[], messages: Message[]) {
  const workerAt = useMemo(() => workerAnchors(workers, messages), [messages, workers]);
  const [open, setOpen] = useState(new Set<string>());
  const toggle = useCallback((id: string) => setOpen((current) => {
    const next = new Set(current);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  }), []);
  return { workerAt, open, toggle };
}

export function WorkerMark({ provider, compact = false, small = false }: { provider: string | null; compact?: boolean; small?: boolean }) {
  // brand marks stay untinted; only the script and unknown-model glyphs take the ink color
  const size = small ? 12 : 14;
  return (
    <span aria-hidden={compact || undefined} className={compact ? "mr-1.5 inline-flex size-3.5 shrink-0 items-center justify-center align-middle" : cn("flex size-6 shrink-0 items-center justify-center rounded-md border border-hairline/40 bg-raised", small && "size-5")}>
      {provider === "script" ? <ScrollText size={size} className="text-ink-secondary" aria-hidden /> : provider ? <ProviderBrandMark driverKind={provider} size={size} /> : <Bot size={size} className="text-ink-secondary" aria-hidden />}
    </span>
  );
}

// Drawn, not typed: text glyph shapes render differently per OS.
function WorkerStatusMark({ state }: { state: WorkerShownState }) {
  return (
    <span aria-hidden data-worker-mark className="flex size-3 shrink-0 items-center justify-center">
      {state === "working" ? <span className={cn("size-2 rounded-full", WORKER_STATUS.working.dot)} />
        : state === "ended" || state === "unknown" || state === "starting" ? <span className="size-2 rounded-full border border-current" />
        : state === "waiting" || state === "helpers" || state === "blocked" ? <span className="flex gap-0.5"><span className="h-2.5 w-0.5 bg-current" /><span className="h-2.5 w-0.5 bg-current" /></span>
        : state === "failed" ? <AlertTriangle size={12} />
        : <Check size={12} />}
    </span>
  );
}

function WorkerStatus({ state, label, tag = false }: { state: WorkerShownState; label?: string; tag?: boolean }) {
  const { t } = useI18n();
  const status = WORKER_STATUS[state];
  return (
    <span data-worker-state={state} data-tag-fit={tag ? Object.values(WORKER_STATUS).map(({ key }) => t(key)).join("\n") : undefined} className={cn("flex shrink-0 items-center gap-1 text-[12.5px]", status.text)}>
      <WorkerStatusMark state={state} />
      {label ?? t(status.key)}
    </span>
  );
}

export function WorkerLine({ run, state, nickFirst = false, pane = false }: ShownRun & { nickFirst?: boolean; pane?: boolean }) {
  const { t } = useI18n();
  const effort = run.model && run.effort ? chipEffortLabel(run.effort, t) : "";
  const short = run.model && run.effort ? chipEffortShortLabel(run.effort, t) : "";
  return (
    <>
      <WorkerMark provider={run.provider} small={pane} />
      <span className={cn("flex min-w-0 flex-1 items-baseline gap-2", pane && run.helper && "max-md:grid max-md:grid-cols-1 max-md:gap-0")}>
        <span className={cn("truncate font-medium text-ink", pane && "min-w-6 grow")}>{run.nick}</span>
        {run.model && (nickFirst ? (
          // Reserve three characters in the pane so a long name cannot hide a short model.
          <>
            <span className={cn("min-w-0 max-w-max truncate whitespace-nowrap text-ink-secondary", effort && "-mr-2", pane ? "basis-[3ch] shrink-0 grow-[999]" : "flex-1")}>{run.model}</span>
            {effort && <span className="shrink-0 whitespace-pre text-ink-secondary">{" · "}{short}</span>}
          </>
        ) : (
          <span className="shrink-0 whitespace-nowrap text-ink-secondary">
            {run.model}
            {effort && <> · {short === effort ? effort : (<><span className="max-md:hidden">{effort}</span><span className="md:hidden">{short}</span></>)}</>}
          </span>
        ))}
      </span>
      <WorkerStatus state={state} tag={pane} />
    </>
  );
}

/** A pane note's words. A report with a plain sentence leads with it and folds the rest under Details. */
export function NoteReport({ note, settled = false }: { note: PaneNote; settled?: boolean }) {
  const { t } = useI18n();
  const text = lateReportText(noteText(note, t, settled), t);
  if (note.plain) {
    return (
      <>
        <div className="text-ink">{note.plain}</div>
        <ErrorDetails raw={text} />
      </>
    );
  }
  return (
    <>
      {note.status && <div className="font-medium text-ink">{t(NOTE_STATUS_KEY[note.status])}</div>}
      {text}
    </>
  );
}

/** A worker run's one transcript row; its notes fold in and open on tap. */
export function WorkerRow({ run, state, live, onOpenTerminalPane, open: expanded, onToggle }: ShownRun & { live: boolean | null; onOpenTerminalPane?: (sessionId: string) => void; open?: boolean; onToggle?: () => void }) {
  const { t } = useI18n();
  const [localOpen, setLocalOpen] = useState(false);
  const open = expanded ?? localOpen;
  const jump = live && run.sessionId && onOpenTerminalPane ? run.sessionId : null;
  const direct = run.keepInList && jump;
  // New chat leaves the transcript plain. In the Workers pane the list sets
  // the border width on the whole row, including any expanded record.
  const divider = !run.keepInList && "border-b border-hairline/40";
  const finished = finishedWorker(state) || state === "ended";
  const where = finished ? "chat.launchRanIn" : live ? "chat.launchRunningIn" : "chat.launchFolder";
  return (
    <div data-worker-run={run.id} className={cn("flex w-full flex-col", run.keepInList && "border-hairline/40")}>
      <button
        type="button"
        onClick={direct ? () => onOpenTerminalPane?.(direct) : onToggle ?? (() => setLocalOpen((v) => !v))}
        aria-expanded={direct ? undefined : open}
        className={cn("group flex w-full", divider, "py-0.5 text-left text-[13px]")}
      >
        {/* A rounded fill on the button itself would curl the divider at its corners. */}
        <span className="flex w-full min-w-0 items-center gap-2.5 rounded-xl px-3 py-1.5 group-hover:bg-raised/50">
          <WorkerLine run={run} state={state} />
          {!direct && <ChevronDown size={12} aria-hidden className={cn("shrink-0 text-ink-secondary transition-transform", open && "rotate-180")} />}
        </span>
      </button>
      <Fold open={open}>
        {/* pane text is untrusted; plain text only, never markdown */}
        <div data-orbit-worker className={cn("flex flex-col gap-2", divider, "py-2 pl-11.5 pr-3 text-[12.5px] leading-relaxed text-ink-secondary",
          run.keepInList && "max-h-28 overflow-y-auto")}>
          {run.folder && (jump ? (
            <button type="button" onClick={() => onOpenTerminalPane?.(jump)} className="self-start text-left underline-offset-2 hover:text-ink hover:underline">
              {t(where, { folder: run.folder })}
            </button>
          ) : (
            <div>{t(where, { folder: run.folder })}</div>
          ))}
          {run.helper && <div className="whitespace-pre-wrap break-words">
            {[...new Set([run.helper.prompt, run.helper.progress, run.helper.result].filter(text => text && text !== run.nick))].join("\n\n") || run.nick}
          </div>}
          {run.notes.map(({ id, note }, index) => (
            <div key={id} className="whitespace-pre-wrap break-words">
              <NoteReport note={note} settled={state === "ended" || run.notes.slice(index + 1).some((later) => later.note.status)} />
            </div>
          ))}
        </div>
      </Fold>
    </div>
  );
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const ENTRY_CLASS = "flex w-full items-center gap-2.5 border-b border-hairline/40 py-2.5 text-left text-[13px] last:border-b-0";

function WorkerEntries({ runs, threadId, livePanes, onOpenTerminalPane, onClose, inset, nickFirst = false, pane = false, hotkeyOf }: { runs: ShownRun[]; threadId?: string; livePanes: Set<string> | null; onOpenTerminalPane?: (sessionId: string) => void; onClose: () => void; inset?: boolean; nickFirst?: boolean; pane?: boolean; hotkeyOf?: (sessionId: string | null) => number | undefined }) {
  const entry = cn(ENTRY_CLASS, inset && "px-3", pane && "py-2 max-md:py-[9px]");
  return (
    // The sheet's list spans its padding, so a phone's overlay scrollbar paints there instead of over the status.
    <ul
      className={cn("min-h-0 overflow-y-auto", !inset && "-mx-5 px-5 overscroll-y-contain touch-pan-down touch-pinch-zoom")}
      onScroll={!inset ? (event) => {
        // Set this before the next touch starts; changing it during a gesture is too late.
        // pan-down names the scroll, not the finger: it lets a finger move up only.
        event.currentTarget.style.touchAction = event.currentTarget.scrollTop > 0 ? "pan-y pinch-zoom" : "pan-down pinch-zoom";
      } : undefined}
    >
      {runs.map((shown) => {
        const sessionId = listedSessionId(shown.run, livePanes);
        const child = shown.run.helper?.childThreadId;
        if (child && threadId) return <li key={shown.run.id}>
          <button type="button" className={cn(entry, "hover:bg-raised/50")} onClick={() => showWorkers(threadId, child)}>
            <WorkerLine {...shown} nickFirst pane />
          </button>
        </li>;
        if (shown.run.keepInList) return <li key={shown.run.id}><WorkerRow {...shown} live={!!sessionId}
          onOpenTerminalPane={onOpenTerminalPane && (id => { onOpenTerminalPane(id); onClose(); })} /></li>;
        if (!onOpenTerminalPane || !sessionId) {
          return (
            <li key={shown.run.id}>
              <div className={entry}>
                <WorkerLine {...shown} nickFirst={nickFirst} pane={pane} />
              </div>
            </li>
          );
        }
        const hotkey = hotkeyOf?.(sessionId);
        return (
          <li key={shown.run.id}>
            <button
              type="button"
              title={hotkey ? shown.run.nick : undefined}
              data-tip-key={hotkey ? shortcutLabel("workerPane", hotkey) : undefined}
              onClick={() => {
                onOpenTerminalPane(sessionId);
                onClose();
              }}
              className={cn(entry, "hover:bg-raised/50")}
            >
              <WorkerLine {...shown} nickFirst={nickFirst} pane={pane} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function TerminalEntry({ onOpenTerminal, onClose, inset, hotkey }: { onOpenTerminal: () => void; onClose: () => void; inset?: boolean; hotkey?: number }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  return (
    <button
      type="button"
      data-worker-terminal=""
      title={hotkey ? t("terminal.open") : undefined}
      data-tip-key={hotkey ? shortcutLabel("workerPane", hotkey) : undefined}
      onClick={() => {
        onOpenTerminal();
        onClose();
      }}
      className={cn(ENTRY_CLASS, "shrink-0 border-t hover:bg-raised/50", inset && "px-3")}
    >
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md border border-hairline/40 bg-raised">
        <TerminalSquare size={18} aria-hidden className="text-ink-secondary" />
      </span>
      <span className="min-w-0 flex-1 truncate font-medium text-ink">{t("terminal.open")}</span>
      {inset && !phone && <kbd className="shrink-0 font-sans text-[12.5px] text-ink-secondary">{window.ogb?.platform === "darwin" ? "⌘" : "Ctrl+"}`</kbd>}
    </button>
  );
}

function WorkerList({ title, runs, livePanes, onClose, onOpenTerminalPane, onOpenTerminal }: { title: string; runs: ShownRun[]; livePanes: Set<string> | null; onClose: () => void; onOpenTerminalPane?: (sessionId: string) => void; onOpenTerminal?: () => void }) {
  const { t } = useI18n();
  const titleId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  });
  useSheetSwipe(panelRef, true, onClose);
  useEffect(() => {
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== "Tab") return;
      const panel = panelRef.current;
      if (!panel) return;
      const focusables = [...panel.querySelectorAll<HTMLElement>(FOCUSABLE)];
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!panel.contains(active)) {
        event.preventDefault();
        event.stopPropagation();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        event.stopPropagation();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        event.stopPropagation();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      if (previouslyFocused && document.contains(previouslyFocused)) previouslyFocused.focus();
    };
  }, []);
  return createPortal(
    <div
      className="animate-fade-in fixed inset-0 z-50 flex items-end justify-center bg-black/55 backdrop-blur-[2px]"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal
        aria-labelledby={titleId}
        data-worker-list
        style={{ maxWidth: PHONE_SHEET_MAX }}
        className="animate-pop-in flex max-h-[80dvh] w-full touch-[pan-up_pinch-zoom] flex-col rounded-t-[24px] border border-hairline/50 bg-panel px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4 shadow-2xl shadow-black/50"
      >
        <div aria-hidden className="mx-auto -mt-2 mb-1 h-1 w-9 shrink-0 rounded-full bg-ink-secondary/40" />
        <div className="mb-1 flex items-center justify-between gap-3">
          <h2 id={titleId} className="text-[15px] font-semibold text-ink">{title}</h2>
          <button ref={closeRef} type="button" onClick={onClose} aria-label={t("workers.close")} className="flex size-11 items-center justify-center rounded-full text-ink-secondary hover:bg-raised hover:text-ink">
            <X size={16} />
          </button>
        </div>
        <WorkerEntries nickFirst runs={runs} livePanes={livePanes} onOpenTerminalPane={onOpenTerminalPane} onClose={onClose} />
        {onOpenTerminal && <TerminalEntry onOpenTerminal={onOpenTerminal} onClose={onClose} />}
      </div>
    </div>,
    document.body,
  );
}

/** The face the chat's header shows: its bot, or the group's picture with the header's retry. */
type WorkerFace = { bot: BotAvatarProps["bot"] } | { picture: string; retry?: unknown };

/** A chat's worker list as its header hands it to the side pane. A group adds its bot jobs. */
export type WorkerSource = { name: string; runs: ShownRun[]; livePanes?: Set<string> | null; paneLabels?: ReadonlyMap<string, string>; waitForLive?: boolean; onOpenTerminalPane?: (sessionId: string) => void; onOpenTerminal?: () => void; jobs?: GroupJobsSource; face?: WorkerFace; readRoster?: () => PeopleRoster | undefined; rosterIdentity?: PeopleRosterIdentity };

export const listedFor = ({ runs, livePanes = null, paneLabels, waitForLive = false }: WorkerSource): ShownRun[] => livePanes === null && waitForLive ? [] : listedRuns(runs, livePanes, paneLabels);

export function workerStripLabel(listed: readonly ShownRun[], t: Translate) {
  const counts = new Map<WorkerShownState, number>();
  for (const { state } of listed) counts.set(state, (counts.get(state) ?? 0) + 1);
  if (counts.has("starting") || counts.has("helpers") || counts.has("blocked") || counts.has("unknown")) {
    const summary = [...counts].map(([state, count]) => t("workers.stateCount", { count, state: t(WORKER_STATUS[state].key) })).join(", ");
    return t("workers.stateSummary", { summary });
  }
  return t("workers.stripAria", {
    working: counts.get("working") ?? 0, waiting: counts.get("waiting") ?? 0,
    failed: counts.get("failed") ?? 0, done: counts.get("done") ?? 0,
  });
}

type SharedWorkerSource = WorkerSource & { rosterVersion: symbol };

const sources = new Map<string, SharedWorkerSource>();
const sourceListeners = new Set<() => void>();
const subscribeSources = (listener: () => void) => { sourceListeners.add(listener); return () => { sourceListeners.delete(listener); }; };
const emitSources = () => { for (const listener of sourceListeners) listener(); };

/** The pane renders in App, away from the chat that owns the runs and terminal callbacks, so the chat shares them by thread. */
export function useShareWorkers(threadId: string, source: WorkerSource | undefined) {
  const on = source !== undefined;
  const { name = "", runs = [], livePanes, paneLabels, waitForLive, onOpenTerminalPane, onOpenTerminal, jobs, face, readRoster, rosterIdentity } = source ?? {};
  const hasRoster = Boolean(readRoster);
  const latestRoster = useRef({ threadId, readRoster, rosterIdentity });
  const [rosterVersion, setRosterVersion] = useState(() => Symbol());
  useLayoutEffect(() => {
    const previous = latestRoster.current;
    latestRoster.current = { threadId, readRoster, rosterIdentity };
    if (previous.threadId === threadId && !sameRosterIdentity(previous.rosterIdentity, rosterIdentity)) setRosterVersion(Symbol());
  }, [threadId, readRoster, rosterIdentity]);
  useEffect(() => {
    if (!on) return;
    const readSharedRoster = () => {
      if (latestRoster.current.threadId === threadId) return latestRoster.current.readRoster?.();
    };
    const shared = { name, runs, livePanes, paneLabels, waitForLive, onOpenTerminalPane, onOpenTerminal, jobs, face, readRoster: hasRoster ? readSharedRoster : undefined, rosterVersion };
    sources.set(threadId, shared);
    emitSources();
    return () => {
      if (sources.get(threadId) !== shared) return;
      sources.delete(threadId);
      emitSources();
    };
  }, [threadId, on, name, runs, livePanes, paneLabels, waitForLive, onOpenTerminalPane, onOpenTerminal, jobs, face, hasRoster, rosterVersion]);
}

export function useSharedWorkers(threadId: string | undefined): SharedWorkerSource | undefined {
  return useSyncExternalStore(subscribeSources, () => (threadId ? sources.get(threadId) : undefined), () => undefined);
}

/** The list's top face, as the chat's header hands it over: its bot, or the group's picture. The robot stays where there is no picture. */
const WorkerCrest = memo(function WorkerCrest({ face, size }: { face?: WorkerFace; size: number }) {
  if (face && "bot" in face) return <span aria-hidden data-worker-crest="bot" className="flex shrink-0"><BotAvatar bot={face.bot} state="happy" size={size} animated={false} /></span>;
  if (face) return <span aria-hidden data-worker-crest="group" className="flex shrink-0"><RoomPicture src={face.picture} retry={face.retry} size={size} /></span>;
  return <span aria-hidden className="show-workers-crest"><Bot size={20} /></span>;
});

/** The side pane's Workers tab: the chat's one worker list. */
export function WorkerPage({ source, threadId, botId, maximized, kept, behind, onClose }: { threadId?: string; botId?: string; behind?: boolean; source: WorkerSource | undefined; maximized: boolean; kept?: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  useEffect(() => { trackScreen("workers"); }, []);
  // The desktop pane goes along on a chat switch, so only the phone's sheet shuts with the worker menus.
  useEffect(() => {
    if (!phone) return;
    window.addEventListener("orbit:close-worker-menu", onClose);
    return () => window.removeEventListener("orbit:close-worker-menu", onClose);
  }, [onClose, phone]);
  const listed = source ? listedFor(source) : [];
  const count = openWorkerCount(listed, source?.livePanes);
  const read = source?.jobs?.read;
  const shownJobs = useRef<GroupJob[]>([]);
  // Behind another tab the page keeps its last rows: a read there converts the whole history on every update.
  // `behind` is only true while the page is hidden (`data-kept`, ShowPane), so nobody reads those rows.
  const jobs = useMemo(() => behind ? shownJobs.current : (shownJobs.current = read ? workerJobs(read()) : []), [read, behind]);
  const child = useWorkerChild(threadId);
  const helper = child && source?.runs.find(item => item.run.helper?.childThreadId === child);
  if (helper && child && threadId && botId) return (
    <div className="verify-watch-frame show-workers" data-maximized={maximized || undefined} data-kept={kept}>
      <HelperChat key={child} botId={botId} threadId={threadId} child={child} title={helper.run.nick}>
        <WorkerLine {...helper} nickFirst pane />
      </HelperChat>
    </div>
  );
  const empty = source?.jobs ? "groupJobs.empty" : "terminal.workersEmpty";
  return (
    <div data-worker-list className="verify-watch-frame show-workers" data-maximized={maximized || undefined} data-kept={kept}>
      <div className="verify-watch-bar show-frame-bar">
        <WorkerCrest face={source?.face} size={phone ? 36 : 38} />
        <div className="show-workers-title">
          <h2 className="show-frame-name">{source ? t("workers.title", { name: source.name }) : t("show.workers")}</h2>
          {count > 0 && <p>{t(count === 1 ? "workers.countOne" : "workers.countMany", { count })}</p>}
        </div>
      </div>
      {jobs.length > 0 && source?.jobs && <GroupJobEntries jobs={jobs} onJump={source.jobs.onJump} onClose={onClose} />}
      {listed.length > 0
        ? <WorkerEntries threadId={botId ? threadId : undefined} inset nickFirst pane runs={listed} livePanes={source?.livePanes ?? null} onOpenTerminalPane={source?.onOpenTerminalPane} onClose={onClose} />
        : source && !jobs.length && (
          <div className="show-workers-empty">
            <p><span aria-hidden><Bot size={14} /></span>{t(empty, { name: source.name })}</p>
            <i aria-hidden /><i aria-hidden /><i aria-hidden />
          </div>
        )}
    </div>
  );
}

export interface PeopleRosterAvatar { name: string; color?: string | null; mascotStyle?: string | null; avatarUrl?: string | null; avatarCrop?: BotAvatarCrop | null; portrait?: string }
export interface PeopleRosterPerson { id: string; name: string; role?: string; here: boolean }
export interface PeopleRosterBot {
  id: string; name: string; avatar: PeopleRosterAvatar;
  title?: string | null; modelText?: string | null; modelAccent?: string;
  status: "working" | "waiting" | "queued" | "idle"; unreachablePc?: string; isLead: boolean; listed: boolean;
}
export interface PeopleRoster { name: string; face?: WorkerFace; people: PeopleRosterPerson[]; bots: PeopleRosterBot[] }

type RosterBot = Pick<DirectoryBot, "id" | "name" | "color" | "mascotStyle" | "avatarUrl" | "avatarCrop" | "title" | "modelSelection" | "pendingModelSelection" | "hidden">;
type RosterRoom = Pick<GroupJobsInput, "bots" | "people" | "host" | "me" | "here" | "working" | "online" | "live" | "needs" | "queued">;

type RosterInputs = {
  name: string; face?: WorkerFace; leadId?: string;
  directory: ReadonlyArray<RosterBot>;
  instances: ReadonlyArray<{ instanceId: string; displayName: string; driverKind?: string; models: { options: ReadonlyArray<{ id: string; label: string; custom?: boolean }> } }>;
  t: Translate;
};

export type PeopleRosterIdentity = RosterInputs & {
  activeIds?: readonly string[]; waitingIds?: readonly string[]; queuedIds?: readonly string[];
  members?: RosterRoom["bots"]; teamBots?: RosterRoom["bots"]; people?: RosterRoom["people"];
  host?: string; meId?: string; meHost?: boolean; live?: boolean; online?: RosterRoom["online"]; localBots?: readonly { id: string }[];
};

function sameRows<T>(a: readonly T[] | undefined, b: readonly T[] | undefined, same: (a: T, b: T) => boolean): boolean {
  if (a === b) return true;
  if (!a?.length || !b?.length) return !a?.length && !b?.length;
  return a.length === b.length && a.every((row, index) => same(row, b[index]!));
}

function sameOnline(a: RosterRoom["online"], b: RosterRoom["online"]): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length === b.length && a.every((id, i) => id === b[i])) return true;
  // Presence and status depend on membership, regardless of order or repeated IDs.
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const id of left) if (!right.has(id)) return false;
  return true;
}

const sameMember = (a: JobBot, b: JobBot) => a === b || (a.id === b.id && a.name === b.name && a.owner === b.owner && a.color === b.color && a.mascotStyle === b.mascotStyle && a.portrait === b.portrait && Boolean(a.hidden) === Boolean(b.hidden));

function sameDirectoryBot(a: RosterBot | undefined, b: RosterBot | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || !sameMember(a, b) || a.title !== b.title || a.avatarUrl !== b.avatarUrl || a.avatarCrop !== b.avatarCrop) return false;
  const left = shownModelSelection(a);
  const right = shownModelSelection(b);
  return left === right || Boolean(left && right && sameModelSelection(left, right));
}

function sameRosterIdentity(a: PeopleRosterIdentity | undefined, b: PeopleRosterIdentity | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.name !== b.name || a.face !== b.face || a.leadId !== b.leadId || a.host !== b.host || a.meId !== b.meId || a.meHost !== b.meHost || a.t !== b.t) return false;
  if (!sameOnline(a.activeIds, b.activeIds) || !sameOnline(a.waitingIds, b.waitingIds) || !sameOnline(a.queuedIds, b.queuedIds)) return false;
  if (a.live !== b.live || !sameOnline(a.online, b.online) || !sameRows(a.localBots, b.localBots, (left, right) => left.id === right.id)) return false;
  if (!sameRows(a.members, b.members, sameMember) || !sameRows(a.teamBots, b.teamBots, sameMember)) return false;
  if (!sameRows(a.people, b.people, (left, right) => left.id === right.id && left.name === right.name)) return false;
  if (a.directory === b.directory && a.instances === b.instances) return true;
  const sameBot = ({ id }: JobBot) => {
    const previous = a.directory.find(bot => bot.id === id);
    const next = b.directory.find(bot => bot.id === id);
    if (!sameDirectoryBot(previous, next)) return false;
    if (a.instances === b.instances || !previous) return true;
    const instanceId = shownModelSelection(previous)?.instanceId;
    const left = a.instances.find(instance => instance.instanceId === instanceId);
    const right = b.instances.find(instance => instance.instanceId === instanceId);
    return left === right || Boolean(left && right && left.displayName === right.displayName && left.driverKind === right.driverKind
      && sameRows(left.models.options, right.models.options, (x, y) => x.id === y.id && x.label === y.label && x.custom === y.custom));
  };
  return (a.members?.every(sameBot) ?? true) && (a.teamBots?.every(sameBot) ?? true);
}

export function buildPeopleRoster(input: RosterInputs & { room: RosterRoom }): PeopleRoster {
  const { room, directory, instances, t } = input;
  const online = new Set(room.online ?? []);
  const working = new Set(room.working.map((bot) => bot.id));
  const people: PeopleRosterPerson[] = [
    { id: room.me.id, name: t("chrome.you"), role: undefined, here: true },
    ...(room.me.host ? [] : [{ id: "host", name: room.host, role: t("teamRoom.host"), here: room.live === true }]),
    ...room.people.filter((person) => person.id !== room.me.id).map((person) => ({ id: person.id, name: person.name, role: undefined, here: online.has(person.id) })),
  ];
  const bots = room.bots.map<PeopleRosterBot>((bot) => {
    const known = directory.find((candidate) => candidate.id === bot.id);
    const face = known ?? bot;
    // Same text BotModelLine shows, resolved here: the tab must not subscribe to the store.
    const shown = known ? shownModelSelection(known) : null;
    const engine = shown ? instances.find((instance) => instance.instanceId === shown.instanceId) : undefined;
    const label = shown && engine ? modelChipText({ instance: engine, model: shown.model, effort: shown.effort }, t) : null;
    return {
      id: bot.id, name: bot.name,
      avatar: { name: face.name, color: face.color ?? null, mascotStyle: face.mascotStyle ?? null, avatarUrl: known?.avatarUrl ?? null, avatarCrop: known?.avatarCrop ?? null, ...(!known && bot.portrait ? { portrait: bot.portrait } : {}) },
      title: known?.title ?? null,
      modelText: label && compactSidebarModelLabel(label),
      modelAccent: label && engine ? modelFamilyAccent(engine.driverKind) : undefined,
      unreachablePc: roomBotReachable(bot, room) ? undefined : roomBotPc(bot, room) ?? "",
      status: room.needs?.has(bot.id) ? "waiting" : working.has(bot.id) ? "working" : room.queued?.includes(bot.id) ? "queued" : "idle",
      isLead: bot.id === input.leadId, listed: Boolean(known),
    };
  }).sort((a, b) => Number(b.isLead) - Number(a.isLead));
  return { name: input.name, face: input.face, people, bots };
}

/** The side pane's People tab uses the roster its chat hands over. */
export const PeoplePage = memo(function PeoplePage({ roster, maximized }: { roster: PeopleRoster; maximized: boolean }) {
  const { t } = useI18n();
  const entry = cn(ENTRY_CLASS, "px-3");
  return (
    <div data-people-list className="verify-watch-frame show-workers" data-maximized={maximized || undefined}>
      <div className="verify-watch-bar show-frame-bar">
        {roster.face ? <WorkerCrest face={roster.face} size={38} /> : <span aria-hidden className="show-workers-crest"><Users size={20} /></span>}
        <div className="show-workers-title">
          <h2 className="show-frame-name">{roster.name}</h2>
          <p>{t("show.peopleHere", { count: roster.people.length + roster.bots.length })}</p>
        </div>
      </div>
      <ul className="min-h-0 overflow-y-auto">
        {roster.people.map((person) => (
          <li key={`person:${person.id}`} data-member="person">
            <div className={entry}>
              <InitialsAvatar initials={profileInitials({ name: person.name })} size={28} tone="bg-control" />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-medium text-ink">{person.name}</span>
                {person.role && <span className="truncate text-[12.5px] text-ink-secondary">{person.role}</span>}
              </span>
              {person.here && <WorkerStatus state="done" label={t("team.online")} />}
            </div>
          </li>
        ))}
        {roster.bots.map((bot) => (
          <li key={`bot:${bot.id}`} data-member="bot">
            <div className={entry}>
              <RoomBotAvatar bot={bot.avatar} state="happy" size={28} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-medium text-ink">{bot.name}</span>
                  {bot.isLead && <span className={DEMO_CHIP}>{t("room.lead")}</span>}
                </span>
                {bot.listed && (
                  <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-ink-secondary">
                    {bot.title && <span className="shrink-0">{bot.title}</span>}
                    {bot.modelText && (
                      <span data-bot-model-line className="flex min-w-0 items-center gap-1.5 text-[13px] text-ink-secondary">
                        <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: bot.modelAccent }} />
                        <span className="min-w-0 flex-1 truncate">{bot.modelText}</span>
                      </span>
                    )}
                  </span>
                )}
              </span>
              {bot.unreachablePc !== undefined
                ? <WorkerStatus state={JOB_MARK.unreachable} label={t(JOB_LABEL.unreachable, { name: bot.unreachablePc })} />
                : bot.status === "idle" ? <WorkerStatus state="ended" label={t("show.idle")} />
                : <WorkerStatus state={JOB_MARK[bot.status]} label={t(JOB_LABEL[bot.status])} />}
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
});

const JOB_MARK = { queued: "ended", working: "working", waiting: "waiting", done: "done", failed: "failed", cancelled: "ended", unreachable: "failed" } as const satisfies Record<GroupJobState, WorkerShownState>;
const JOB_LABEL = { queued: "groupJobs.queued", working: "workers.working", waiting: "groupJobs.needsSomeone", done: "workers.done", failed: "groupJobs.couldntFinish", cancelled: "groupJobs.cancelled", unreachable: "groupJobs.cantReach" } as const satisfies Record<GroupJobState, string>;

/** A group's bot jobs: a tap lands on the ask, or on a finished job's answer. A live row names no ask, so it has no tap. */
function GroupJobEntries({ jobs, onJump, onClose }: { jobs: GroupJob[]; onJump: (messageId: string) => void; onClose: () => void }) {
  const { t } = useI18n();
  const ticking = jobs.some((job) => job.state === "working" || job.state === "unreachable");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [ticking]);
  return (
    <ul data-group-jobs className="min-h-0 shrink-0 overflow-y-auto">
      {jobs.map((job) => {
        if (job.id.startsWith("helper:")) {
          const time = new Date(job.since);
          return (
            <li key={job.id}>
              <div data-group-job={job.id} data-job-state={job.state} className={cn(ENTRY_CLASS, "px-3")}>
                <WorkerMark provider={null} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="break-words font-medium text-ink">{job.bot} · {job.id.slice(7)}</span>
                  <span data-job-meta className="break-words text-[12.5px] text-ink-secondary">
                    {job.pc} · <time dateTime={time.toISOString()}>{time.toLocaleString()}</time>
                  </span>
                </span>
                <WorkerStatus state={job.state === "unreachable" ? "ended" : JOB_MARK[job.state]} label={t(job.state === "unreachable" ? "groupJobs.unknown" : JOB_LABEL[job.state])} />
              </div>
            </li>
          );
        }
        const target = job.askId && (job.state === "done" && job.answerId ? job.answerId : job.askId);
        const minutes = Math.max(0, Math.floor((now - job.since) / 60_000));
        const meta = [
          job.asker === undefined ? "" : job.asker === null ? t("groupJobs.forYou") : t("groupJobs.for", { name: job.asker }),
          // the status already names the PC it can't reach, and a phone row has no room for both
          job.state === "unreachable" ? "" : job.pc === null ? t("groupJobs.onYourPc") : t("groupJobs.onPc", { name: job.pc }),
          job.state === "working" ? (job.step ? t(`activity.${job.step}`) : termElapsed(now - job.since))
            : job.state === "done" && job.took !== undefined ? termElapsed(job.took)
            : job.state === "cancelled" && job.stoppedBy !== undefined ? (job.stoppedBy === null ? t("askEnd.youStopped") : t("askEnd.stoppedBy", { name: job.stoppedBy }))
            : job.state === "failed" && job.failReason ? t(`askEnd.reason.${job.failReason}`)
            : job.state === "unreachable" ? (minutes ? t("groupJobs.lastUpdate", { count: minutes }) : t("groupJobs.lastUpdateNow"))
            : "",
          job.state === "done" && !job.answerId ? t("groupJobs.noAnswer") : "",
        ].filter(Boolean).join(" · ");
        const row = (
          <>
            <WorkerMark provider={null} />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate font-medium text-ink">{job.bot}</span>
              <span data-job-meta className="truncate text-[12.5px] text-ink-secondary">{meta}</span>
            </span>
            <WorkerStatus state={JOB_MARK[job.state]} label={t(JOB_LABEL[job.state], { name: job.pc ?? "" })} />
          </>
        );
        return (
          <li key={job.id}>
            {target ? (
              <button
                type="button"
                data-group-job={job.id}
                data-job-state={job.state}
                data-job-target={target}
                onClick={() => {
                  onJump(target);
                  onClose();
                }}
                className={cn(ENTRY_CLASS, "px-3 hover:bg-raised/50")}
              >
                {row}
              </button>
            ) : (
              <div data-group-job={job.id} data-job-state={job.state} className={cn(ENTRY_CLASS, "px-3")}>{row}</div>
            )}
          </li>
        );
      })}
    </ul>
  );
}

/** A terminal header's chip for its listed panes. Opens the worker list. */
export function WorkerChip({ name, runs, livePanes = null, paneLabels, endedPanes, waitForLive = false, onOpenTerminalPane, onOpenTerminal, hotkeyOf, className }: { name: string; runs: ShownRun[]; livePanes?: Set<string> | null; paneLabels?: ReadonlyMap<string, string>; endedPanes?: ReadonlySet<string>; waitForLive?: boolean; onOpenTerminalPane?: (sessionId: string) => void; onOpenTerminal?: () => void; hotkeyOf?: (sessionId: string | null) => number | undefined; className?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open) trackScreen("workers"); }, [open]);
  const [right, setRight] = useState(0);
  const [width, setWidth] = useState(440);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const listed = livePanes === null && waitForLive ? [] : listedRuns(runs, livePanes, paneLabels, endedPanes);
  const shown = listed.length > 0 || Boolean(onOpenTerminal);
  const [phone, setPhone] = useState(isPhone);
  useEffect(() => {
    const media = window.matchMedia?.(PHONE_QUERY);
    const flip = () => {
      setPhone(isPhone());
      setOpen(false);
    };
    media?.addEventListener?.("change", flip);
    return () => media?.removeEventListener?.("change", flip);
  }, []);
  useEffect(() => {
    if (!shown) setOpen(false);
  }, [shown]);
  useBackLayer(open && phone, () => setOpen(false));
  const menu = usePresence(open && !phone);
  useLayoutEffect(() => {
    if (!open || phone || !rootRef.current) return;
    const root = rootRef.current;
    const main = root.closest("main");
    const place = () => {
      // The menu hangs left of the chip; the chat column clips its edges.
      const row = root.getBoundingClientRect();
      const bounds = main?.getBoundingClientRect();
      const [min, max] = bounds ? [bounds.left + 8, bounds.right - 8] : [8, window.innerWidth - 8];
      const menuWidth = Math.min(440, max - min);
      setWidth(menuWidth);
      setRight(row.right - Math.min(Math.max(row.right, min + menuWidth), max));
    };
    place();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(root);
    if (main) observer?.observe(main);
    window.addEventListener("resize", place);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [open, phone]);
  useEffect(() => {
    if (!open || phone) return;
    let byEscape = false;
    const onDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && rootRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (document.querySelector("[data-media-viewer]")) return;
      event.preventDefault();
      event.stopPropagation();
      byEscape = true;
      setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey, true);
      if (byEscape) buttonRef.current?.focus();
    };
  }, [open, phone]);
  useEffect(() => {
    if (!shown) return;
    const onToggle = () => {
      // Chat stays mounted under the terminal, so only the chip that is not inert answers Alt+W; a docked terminal leaves it to the Workers pane.
      if (rootRef.current?.closest("[inert], [data-side]")) return;
      if (open && rootRef.current?.contains(document.activeElement)) buttonRef.current?.focus();
      setOpen(!open);
    };
    window.addEventListener("orbit:toggle-worker-menu", onToggle);
    return () => window.removeEventListener("orbit:toggle-worker-menu", onToggle);
  }, [shown, open]);
  useEffect(() => {
    if (!open) return;
    const onClose = () => setOpen(false);
    window.addEventListener("orbit:close-worker-menu", onClose);
    return () => window.removeEventListener("orbit:close-worker-menu", onClose);
  }, [open]);
  if (!shown) return null;
  const first = listed[0];
  const count = openWorkerCount(listed, livePanes);
  const close = () => setOpen(false);
  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        ref={buttonRef}
        type="button"
        data-worker-strip=""
        onClick={() => setOpen((current) => !current)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={workerStripLabel(listed, t)}
        title={t("workers.tooltip")}
        data-tip-key={shortcutLabel("workers")}
        className={cn("relative flex shrink-0 items-center whitespace-nowrap", className)}
      >
        <span data-worker-chip-desktop className={cn("hidden items-center gap-1.5 rounded-md px-1.5 py-1 md:flex @max-4xl/chathead:!hidden", !className && "hover:bg-raised")}>
          <Bot size={15} aria-hidden className="shrink-0 text-ink-secondary" />
          {first && <span aria-hidden className="text-[13px] text-ink-secondary">{t(count === 1 ? "workers.countOne" : "workers.countMany", { count })}</span>}
          {first && <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", WORKER_STATUS[first.state].dot)} />}
        </span>
        {/* md: sizes apply when a narrow chat header unhides this compact form on desktop. */}
        <span data-worker-chip-phone className="relative flex items-center gap-1 md:hidden md:p-1.5 @max-4xl/chathead:!flex">
          <Bot size={15} aria-hidden className="shrink-0 text-ink-secondary md:size-[18px]" />
          {count >= 2 && <span aria-hidden className="text-[12px] tabular-nums text-ink-secondary">{count}</span>}
          {first && <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", WORKER_STATUS[first.state].dot)} />}
          <span aria-hidden className="absolute left-1/2 top-1/2 size-11 -translate-x-1/2 -translate-y-1/2" />
        </span>
      </button>
      {open && phone && <WorkerList title={t("workers.title", { name })} runs={listed} livePanes={livePanes} onClose={close} onOpenTerminalPane={onOpenTerminalPane} onOpenTerminal={onOpenTerminal} />}
      {menu.mounted && (
        <div
          data-worker-list
          data-closing={menu.closing || undefined}
          inert={menu.closing}
          role={menu.closing ? undefined : "dialog"}
          aria-labelledby={titleId}
          style={{ right, width }}
          className={cn(MENU_CLASS, "absolute top-full mt-1 overflow-hidden")}
        >
          <h2 id={titleId} className="px-3 py-2 text-[15px] font-semibold text-ink">{t("workers.title", { name })}</h2>
          <div className="max-h-[320px] overflow-y-auto">
            <WorkerEntries inset nickFirst runs={listed} livePanes={livePanes} onOpenTerminalPane={onOpenTerminalPane} onClose={close} hotkeyOf={hotkeyOf} />
          </div>
          {onOpenTerminal && <TerminalEntry inset onOpenTerminal={onOpenTerminal} onClose={close} hotkey={hotkeyOf?.(null)} />}
        </div>
      )}
    </div>
  );
}
