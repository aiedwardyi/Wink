import { Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type FocusEvent, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, Bot, Check, ChevronDown, MessageSquare, MoreHorizontal, ScrollText, TerminalSquare, Trash2, Users, X } from "lucide-react";

import { cn } from "@/lib/cn";
import { useI18n, type Translate } from "@/lib/i18n";
import { useActiveJoinedRoom } from "@/lib/joined-rooms";
import { chipEffortLabel, chipEffortShortLabel, modelChipText } from "@/lib/model-chip";
import { NOTE_STATUS_KEY, noteText } from "@/lib/pane-note";
import { lateReportText } from "@/lib/late-report";
import { isPhone, PHONE_QUERY, PHONE_SHEET_MAX } from "@/lib/phone-swipe";
import { groupRoster, keepOrder, rowKey, type RosterHead } from "@/lib/room-roster";
import { useBackLayer } from "@/lib/use-back-layer";
import { useIsPhone, useSheetSwipe } from "@/lib/use-phone-swipe";
import { usePresence } from "@/lib/use-presence";
import { shownModelSelection, useStore, type Bot as DirectoryBot, type Group, type Message } from "@/state/store";
import type { PaneNote } from "../../shared/pane-note";
import type { BotAvatarCrop } from "../../shared/bot-avatar";
import { sameModelSelection } from "../../shared/model-selection";
import { roomBotPc, roomBotReachable, type GroupJob, type GroupJobState, type GroupJobsInput, type GroupJobsSource, type JobBot } from "@/lib/group-jobs";
import { listedRuns, listedSessionId, workerAnchors, type PaneLabel, type WorkerRun, type WorkerShownState } from "@/lib/worker-runs";
import { activeWorker, finishedWorker, type WorkerActivity } from "@/lib/worker-state";
import { openWorkerCount } from "@/lib/worker-status";
import { BotAvatar, InitialsAvatar, PersonFace, profileInitials, RoomBotAvatar, type BotAvatarProps } from "./Avatar";
import { compactSidebarModelLabel } from "./BotModelLine";
import { DEMO_CHIP, SOFT_CHIP } from "@/lib/chip-style";
import { ErrorDetails } from "./ErrorDetails";
import { ProviderBrandMark } from "./ProviderIcons";
import { Fold } from "./Fold";
import { HostGuestLink } from "./GuestLink";
import { RoomPicture } from "./RoomPicture";
import { groupMemberWorkers, MemberWorkerRows, type MemberWorkersData } from "./MemberWorkers";
import { ContextActionMenu, holdToOpen, isTouchPrimary, MENU_CLASS, type ContextActionItem } from "./MessageMenu";
import { runAskedRemove, type AskedRemove } from "./RemoveBotConfirm";
import { HostAddBot, useBotsDraft } from "./RoomDetailsBots";
import { HostInviteCode, JoinedInviteCode, useHostPeopleManage, useJoinedPeopleManage } from "./RoomDetailsPeople";
import type { RoomProblemMessage, ShareSwitch } from "./ShareBot";
import { RoomOwnName } from "./RoomOwnName";
import { JoinedAddBot } from "./RoomTeamBots";
import { trackScreen } from "@/lib/usage-stats";
import { shortcutLabel } from "@/lib/shortcuts";
import { workerPaneStatus } from "./worker-pane-status";

// `ink` is the number on a count badge filled with `dot`. "" only where a .bg-x rule in styles.css already sets the color (it beats a text-x utility): bg-accent and bg-danger.
export const WORKER_STATUS = {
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
        : state === "ended" ? <span className="size-2 rounded-full border border-current" />
        : state === "waiting" || state === "helpers" || state === "blocked" ? <span className="flex gap-0.5"><span className="h-2.5 w-0.5 bg-current" /><span className="h-2.5 w-0.5 bg-current" /></span>
        : state === "failed" ? <AlertTriangle size={12} />
        : <Check size={12} />}
    </span>
  );
}

export function WorkerStatus({ state, label, tag = false }: { state: WorkerShownState; label?: string; tag?: boolean }) {
  const { t, locale } = useI18n();
  const tags = tag ? workerPaneStatus(t, locale) : undefined;
  const mark = tags?.[state].state ?? state;
  const status = WORKER_STATUS[mark];
  const tagFit = tags && Object.values(tags).map(entry => entry.label).join("\n");
  return (
    <span data-worker-state={mark} data-tag-fit={tagFit} className={cn("flex shrink-0 items-center gap-1 text-[12.5px]", status.text)}>
      <WorkerStatusMark state={mark} />
      {label ?? tags?.[state].label ?? t(status.key)}
    </span>
  );
}

/** The PC shows with the mouse or focus on the row (PaneTray.css), in a layer over the name: beside it where there is room, else above it. There its margins take away its height, for a row has no room for a line under the model. */
export function WorkerName({ nick, pc, model, pane, children, className }: { nick: string; pc?: string | null; model?: string | null; pane?: boolean; children?: ReactNode; className: string }) {
  return (
    <span className={cn("flex min-w-0 flex-1 items-baseline", pc && "@container", pc && !pane && "relative", className)}>
      {pc ? (
        <span data-name-fit={nick} className={cn("font-medium", pane ? "relative min-w-6 grow" : "min-w-0")}>
          <span className={cn("absolute inset-0 flex flex-wrap-reverse content-center items-baseline", pane ? "gap-x-2" : "gap-x-3")}>
            <span data-model-fit={model} className={cn("flex max-w-full items-baseline", className)}>
              <span className="truncate text-ink">{nick}</span>
            </span>
            <span data-job-pc className={cn("max-w-[100cqw] shrink-0 truncate text-[12px] leading-[16px] font-normal text-ink-secondary", pane ? "-mt-[10px] -mb-[6px]" : "-mt-[11px] -mb-[5px]")}>{pc}</span>
          </span>
        </span>
      ) : <span className={cn("truncate font-medium text-ink", pane && "min-w-6 grow")}>{nick}</span>}
      {children}
    </span>
  );
}

function WorkerLine({ run, state, nickFirst = false, pane = false }: ShownRun & { nickFirst?: boolean; pane?: boolean }) {
  const { t } = useI18n();
  const effort = run.model && run.effort ? chipEffortLabel(run.effort, t) : "";
  const short = run.model && run.effort ? chipEffortShortLabel(run.effort, t) : "";
  return (
    <>
      <WorkerMark provider={run.provider} small={pane} />
      <WorkerName nick={run.nick} pc={pane ? run.pc : undefined} pane={pane} className="gap-2">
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
      </WorkerName>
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

/** A worker run's one transcript row. An open pane goes straight to its terminal; a closed one has none, so its report folds open. */
export function WorkerRow({ run, state, live, onOpenTerminalPane, open: expanded, onToggle }: ShownRun & { live: boolean | null; onOpenTerminalPane?: (sessionId: string) => void; open?: boolean; onToggle?: () => void }) {
  const { t } = useI18n();
  const [localOpen, setLocalOpen] = useState(false);
  const open = expanded ?? localOpen;
  const jump = live && run.sessionId && onOpenTerminalPane ? run.sessionId : null;
  const finished = finishedWorker(state);
  const where = finished ? "chat.launchRanIn" : live ? "chat.launchRunningIn" : "chat.launchFolder";
  return (
    <div data-worker-run={run.id} className="flex w-full flex-col">
      <button
        type="button"
        onClick={jump ? () => onOpenTerminalPane?.(jump) : onToggle ?? (() => setLocalOpen((v) => !v))}
        aria-expanded={jump ? undefined : open}
        className="group flex w-full border-b border-hairline/40 py-0.5 text-left text-[13px]"
      >
        {/* A rounded fill on the button itself would curl the divider at its corners. */}
        <span className="flex w-full min-w-0 items-center gap-2.5 rounded-xl px-3 py-1.5 group-hover:bg-raised/50">
          <WorkerLine run={run} state={state} />
          {!jump && <ChevronDown size={12} aria-hidden className={cn("shrink-0 text-ink-secondary transition-transform", open && "rotate-180")} />}
        </span>
      </button>
      <Fold open={open && !jump}>
        {/* pane text is untrusted; plain text only, never markdown */}
        <div data-orbit-worker className="flex flex-col gap-2 border-b border-hairline/40 py-2 pl-11.5 pr-3 text-[12.5px] leading-relaxed text-ink-secondary">
          {run.folder && <div>{t(where, { folder: run.folder })}</div>}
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

function WorkerEntries({ runs, livePanes, onOpenTerminalPane, onClose, inset, nickFirst = false, pane = false, hotkeyOf }: { runs: ShownRun[]; livePanes: Set<string> | null; onOpenTerminalPane?: (sessionId: string) => void; onClose: () => void; inset?: boolean; nickFirst?: boolean; pane?: boolean; hotkeyOf?: (sessionId: string | null) => number | undefined }) {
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
        if (!onOpenTerminalPane || !sessionId) {
          return (
            <li key={shown.run.id}>
              <div className={entry} tabIndex={pane && shown.run.pc ? 0 : undefined}>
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

export type PeopleTarget = { kind: "host"; groupId: string } | { kind: "joined"; roomId: string };
export type MentionPeer = { id: string; name: string };

/** A chat's worker list as its header hands it to the side pane. A group adds its bot jobs and People roster. */
export type WorkerSource = { name: string; runs: ShownRun[]; livePanes?: Set<string> | null; paneLabels?: ReadonlyMap<string, PaneLabel>; activities?: ReadonlyMap<string, WorkerActivity>; waitForLive?: boolean; onOpenTerminalPane?: (sessionId: string) => void; onOpenTerminal?: () => void; jobs?: GroupJobsSource; helpers?: readonly GroupJob[]; face?: WorkerFace; readRoster?: () => PeopleRoster | undefined; rosterIdentity?: PeopleRosterIdentity; peopleTarget?: PeopleTarget; onMention?: (peer: MentionPeer) => void };

export function listedFor({ runs, livePanes = null, paneLabels, activities, waitForLive = false }: WorkerSource): ShownRun[] {
  if (!livePanes) return listedRuns(waitForLive ? runs.filter(({ run }) => run.remote) : runs, null);
  // Only the list includes remote sessions. Terminal actions still use the local roster.
  const remote = new Set<string>();
  for (const { run } of runs) if (run.remote && run.sessionId && !livePanes.has(run.sessionId)) remote.add(run.sessionId);
  const panes = remote.size ? new Set([...livePanes, ...remote]) : livePanes;
  const listed = listedRuns(runs, panes, paneLabels, undefined, activities);
  return remote.size ? listed.filter(({ run, state }) => !run.sessionId || !remote.has(run.sessionId) || run.activity?.open || activeWorker(state)) : listed;
}

export function workerList(source: WorkerSource) {
  const runs = listedFor(source);
  const helpers = source.helpers ?? [];
  if (!helpers.length) return { runs, helpers };
  const byPane = new Map(helpers.flatMap(job => job.sessionId ? [[job.sessionId, job] as const] : []));
  const pending = new Map(helpers.filter(job => !job.sessionId).map(job => [job.id, job]));
  const matched = new Set<GroupJob>();
  const merged = runs.map(shown => {
    const { run } = shown;
    const job = (run.sessionId ? byPane.get(run.sessionId) : undefined) ?? (run.helperId && pending.get(`helper:${run.helperId}`));
    if (!job || (run.botId && run.botId !== job.botId)) return shown;
    matched.add(job);
    const result = job.state === "done" || job.state === "failed" ? job.state : undefined;
    const state = result && activeWorker(shown.state) && !run.permission && job.since >= (run.activitySince ?? 0) ? result : shown.state;
    return { state, run: { ...run, botId: job.botId, pc: job.pc ?? run.pc, nick: job.nick ?? run.nick } };
  });
  return { runs: merged, helpers: helpers.filter(job => !matched.has(job)) };
}

export function workerStripLabel(listed: readonly ShownRun[], t: Translate) {
  const counts = new Map<WorkerShownState, number>();
  for (const { state } of listed) counts.set(state, (counts.get(state) ?? 0) + 1);
  if (counts.has("helpers") || counts.has("blocked")) {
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
  const { name = "", runs = [], livePanes, paneLabels, activities, waitForLive, onOpenTerminalPane, onOpenTerminal, jobs, helpers, face, readRoster, rosterIdentity, peopleTarget, onMention } = source ?? {};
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
    const shared = { name, runs, livePanes, paneLabels, activities, waitForLive, onOpenTerminalPane, onOpenTerminal, jobs, helpers, face, readRoster: hasRoster ? readSharedRoster : undefined, rosterVersion, peopleTarget, onMention };
    sources.set(threadId, shared);
    emitSources();
    return () => {
      if (sources.get(threadId) !== shared) return;
      sources.delete(threadId);
      emitSources();
    };
  }, [threadId, on, name, runs, livePanes, paneLabels, activities, waitForLive, onOpenTerminalPane, onOpenTerminal, jobs, helpers, face, hasRoster, rosterVersion, peopleTarget, onMention]);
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
export function WorkerPage({ source, maximized, kept, onClose }: { source: WorkerSource | undefined; maximized: boolean; kept?: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  useEffect(() => { trackScreen("workers"); }, []);
  // The desktop pane goes along on a chat switch, so only the phone's sheet shuts with the worker menus.
  useEffect(() => {
    if (!phone) return;
    window.addEventListener("orbit:close-worker-menu", onClose);
    return () => window.removeEventListener("orbit:close-worker-menu", onClose);
  }, [onClose, phone]);
  const { runs: listed, helpers } = source ? workerList(source) : { runs: [], helpers: [] };
  const count = openWorkerCount(listed, source?.livePanes);
  return (
    <div data-worker-list className="verify-watch-frame show-workers" data-maximized={maximized || undefined} data-kept={kept}>
      <div className="verify-watch-bar show-frame-bar">
        <WorkerCrest face={source?.face} size={phone ? 36 : 38} />
        <div className="show-workers-title">
          <h2 className="show-frame-name">{source ? t("workers.title", { name: source.name }) : t("show.workers")}</h2>
          {count > 0 && <p>{t(count === 1 ? "workers.countOne" : "workers.countMany", { count })}</p>}
        </div>
      </div>
      {helpers.length > 0 && <HelperJobEntries jobs={helpers} />}
      {listed.length > 0
        ? <WorkerEntries inset nickFirst pane runs={listed} livePanes={source?.livePanes ?? null} onOpenTerminalPane={source?.onOpenTerminalPane} onClose={onClose} />
        : source && !helpers.length && (
          <div className="show-workers-empty">
            <p><span aria-hidden><Bot size={14} /></span>{t("terminal.workersEmpty", { name: source.name })}</p>
            <i aria-hidden /><i aria-hidden /><i aria-hidden />
          </div>
        )}
    </div>
  );
}

export interface PeopleRosterAvatar { name: string; color?: string | null; mascotStyle?: string | null; avatarUrl?: string | null; avatarCrop?: BotAvatarCrop | null; portrait?: string }
/** `photo` is the picture to show for them: their Settings photo, never anyone's path. */
export interface PeopleRosterPerson { id: string; name: string; kind: "you" | "host" | "person" | "removed"; role?: string; here: boolean; photo?: string; bots: PeopleRosterBot[] }
export interface PeopleRosterBot {
  id: string; name: string; owner: string; avatar: PeopleRosterAvatar;
  modelText?: string | null; modelDriverKind?: string;
  status: "working" | "waiting" | "queued" | "idle"; unreachablePc?: string; isLead: boolean;
}
export interface PeopleRoster { name: string; face?: WorkerFace; people: PeopleRosterPerson[]; bots: PeopleRosterBot[]; strays?: PeopleRosterBot[]; removed?: PeopleRosterPerson[] }

type RosterBot = Pick<DirectoryBot, "id" | "name" | "color" | "mascotStyle" | "avatarUrl" | "avatarCrop" | "modelSelection" | "pendingModelSelection" | "hidden">;
/** `photo` is the version of their Settings photo the host named. */
type RosterPerson = { id: string; name: string; photo?: string };
/** Where the room's photos load (`base`), the host's photo version, and this PC's own Settings photo. */
type RosterPhotos = { base?: string; host?: string; mine?: string };
type RosterRoom = Omit<Pick<GroupJobsInput, "bots" | "people" | "host" | "me" | "here" | "working" | "online" | "live" | "needs" | "queued">, "people" | "me"> & {
  people: readonly RosterPerson[];
  me: { id: string; name?: string; host?: boolean };
  hostSeats?: readonly string[];
  removed?: ReadonlyArray<{ id: string; name: string }>;
};

type RosterInputs = {
  name: string; face?: WorkerFace; leadId?: string; photos?: RosterPhotos;
  directory: ReadonlyArray<RosterBot>;
  instances: ReadonlyArray<{ instanceId: string; displayName: string; driverKind?: string; models: { options: ReadonlyArray<{ id: string; label: string; custom?: boolean }> } }>;
  t: Translate;
};

export type PeopleRosterIdentity = RosterInputs & {
  activeIds?: readonly string[]; waitingIds?: readonly string[]; queuedIds?: readonly string[];
  members?: RosterRoom["bots"]; teamBots?: RosterRoom["bots"]; people?: RosterRoom["people"];
  host?: string; hostSeats?: readonly string[]; removed?: RosterRoom["removed"];
  meId?: string; meName?: string; meHost?: boolean; live?: boolean; online?: RosterRoom["online"]; localBots?: readonly { id: string }[];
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

const sameModel = (a: JobBot, b: JobBot) => a.model?.kind === b.model?.kind && a.model?.label === b.model?.label;
const sameMember = (a: JobBot, b: JobBot) => a === b || (a.id === b.id && a.name === b.name && a.owner === b.owner && a.color === b.color && a.mascotStyle === b.mascotStyle && a.portrait === b.portrait && Boolean(a.hidden) === Boolean(b.hidden));

function sameDirectoryBot(a: RosterBot | undefined, b: RosterBot | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || !sameMember(a, b) || a.avatarUrl !== b.avatarUrl || a.avatarCrop !== b.avatarCrop) return false;
  const left = shownModelSelection(a);
  const right = shownModelSelection(b);
  return left === right || Boolean(left && right && sameModelSelection(left, right));
}

function sameRosterIdentity(a: PeopleRosterIdentity | undefined, b: PeopleRosterIdentity | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.name !== b.name || a.face !== b.face || a.leadId !== b.leadId || a.host !== b.host || a.meId !== b.meId || a.meName !== b.meName || a.meHost !== b.meHost || a.t !== b.t) return false;
  if (!sameOnline(a.activeIds, b.activeIds) || !sameOnline(a.waitingIds, b.waitingIds) || !sameOnline(a.queuedIds, b.queuedIds)) return false;
  if (a.live !== b.live || !sameOnline(a.online, b.online) || !sameOnline(a.hostSeats, b.hostSeats) || !sameRows(a.localBots, b.localBots, (left, right) => left.id === right.id)) return false;
  if (!sameRows(a.members, b.members, sameMember) || !sameRows(a.teamBots, b.teamBots, sameMember)) return false;
  if (!sameRows(a.members, b.members, sameModel) || !sameRows(a.teamBots, b.teamBots, sameModel)) return false;
  if (a.photos?.base !== b.photos?.base || a.photos?.host !== b.photos?.host || a.photos?.mine !== b.photos?.mine) return false;
  if (!sameRows(a.people, b.people, (left, right) => left.id === right.id && left.name === right.name && left.photo === right.photo)) return false;
  if (!sameRows(a.removed, b.removed, (left, right) => left.id === right.id && left.name === right.name)) return false;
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

const leadFirst = (a: PeopleRosterBot, b: PeopleRosterBot) => Number(b.isLead) - Number(a.isLead);

export function buildPeopleRoster(input: RosterInputs & { room: RosterRoom }): PeopleRoster {
  const { room, directory, instances, t } = input;
  const online = new Set(room.online ?? []);
  const working = new Set(room.working.map((bot) => bot.id));
  const hostSeatIds = new Set(["host", ...(room.hostSeats ?? [])]);
  const heads: Array<RosterHead & { role?: string; here: boolean; photo?: string }> = [];
  const { base, host: hostPhoto, mine } = input.photos ?? {};
  const photo = (id: string, version?: string) => (base && version ? `${base}/${id}?v=${version}` : undefined);
  if (room.me.host) {
    const seats = [room.me.id, ...(room.hostSeats ?? [])].filter((id) => id && id !== "host");
    heads.push({ id: "host", name: room.host.trim() || t("chrome.you"), kind: "you", seats, here: true, photo: mine });
  } else {
    const self = room.people.find((person) => person.id === room.me.id);
    const selfName = self?.name.trim() || room.me.name?.trim() || t("chrome.you");
    heads.push({ id: room.me.id, name: selfName, kind: "you", here: true, photo: mine });
    heads.push({ id: "host", name: room.host || t("teamRoom.host"), kind: "host", role: t("teamRoom.host"), seats: room.hostSeats, here: room.live === true, photo: photo("host", hostPhoto) });
  }
  for (const person of room.people) {
    if (person.id === room.me.id || hostSeatIds.has(person.id)) continue;
    heads.push({ id: person.id, name: person.name, kind: "person", here: online.has(person.id), photo: photo(person.id, person.photo) });
  }
  for (const person of room.removed ?? []) {
    heads.push({ id: person.id, name: person.name, kind: "removed", here: false });
  }
  const mappedBots = room.bots.map<PeopleRosterBot>((bot) => {
    const known = directory.find((candidate) => candidate.id === bot.id);
    const face = known ?? bot;
    // Same text BotModelLine shows, resolved here: the tab must not subscribe to the store.
    const shown = known ? shownModelSelection(known) : null;
    const engine = shown ? instances.find((instance) => instance.instanceId === shown.instanceId) : undefined;
    const label = shown && engine ? modelChipText({ instance: engine, model: shown.model, effort: shown.effort }, t) : null;
    return {
      id: bot.id, name: bot.name, owner: bot.owner ?? "host",
      avatar: { name: face.name, color: face.color ?? null, mascotStyle: face.mascotStyle ?? null, avatarUrl: known?.avatarUrl ?? null, avatarCrop: known?.avatarCrop ?? null, ...(!known && bot.portrait ? { portrait: bot.portrait } : {}) },
      modelText: label ? compactSidebarModelLabel(label) : bot.model?.label ?? label,
      // another PC's bot: the engine and name its own PC sent
      modelDriverKind: label ? engine?.driverKind : bot.model?.kind,
      unreachablePc: roomBotReachable(bot, room) ? undefined : roomBotPc(bot, room) ?? "",
      status: room.needs?.has(bot.id) ? "waiting" : working.has(bot.id) ? "working" : room.queued?.includes(bot.id) ? "queued" : "idle",
      isLead: bot.id === input.leadId,
    };
  });
  const grouped = groupRoster(heads, mappedBots);
  const people: PeopleRosterPerson[] = [];
  const removed: PeopleRosterPerson[] = [];
  for (const row of grouped.rows) {
    row.bots.sort(leadFirst);
    const item: PeopleRosterPerson = { id: row.id, name: row.name, kind: row.kind, role: row.role, here: row.here, ...(row.photo ? { photo: row.photo } : {}), bots: row.bots };
    if (row.kind === "removed") removed.push(item);
    else people.push(item);
  }
  const strays = [...grouped.strays].sort(leadFirst);
  const bots = [...mappedBots].sort(leadFirst);
  return { name: input.name, face: input.face, people, bots, strays, removed };
}

const ROW_CONTROL = 'button, input, textarea, [role="switch"]';
const MORE_CLASS = "ml-1 flex size-7 shrink-0 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink";
const HOVER_MORE_CLASS = "opacity-0 group-hover/row:opacity-100 focus-visible:opacity-100";

function useHeldOrder<R extends RosterHead>(rows: readonly R[]) {
  const held = useRef<string[] | null>(null);
  const inside = useRef({ hover: false, focus: false });
  const latest = useRef<string[]>([]);
  latest.current = rows.map(rowKey);
  const [, setPin] = useState(0);
  const freeze = (kind: "hover" | "focus") => {
    inside.current[kind] = true;
    held.current ??= latest.current;
  };
  const release = (kind: "hover" | "focus", still: boolean) => {
    inside.current[kind] = still;
    if (inside.current.hover || inside.current.focus || !held.current) return;
    held.current = null;
    setPin((n) => n + 1);
  };
  return {
    rows: held.current ? keepOrder(rows, held.current) : rows,
    hold: {
      onPointerEnter: () => freeze("hover"),
      onPointerLeave: () => release("hover", false),
      onFocusCapture: () => freeze("focus"),
      onBlurCapture: (event: FocusEvent<HTMLElement>) => release("focus", event.currentTarget.contains(event.relatedTarget as Node | null)),
    },
  };
}

interface PeopleActions {
  editableSelf?: boolean;
  selfName?: string;
  selfFallback?: string;
  canRemovePerson?: (person: PeopleRosterPerson) => (() => void) | undefined;
  canRemoveBot?: (bot: PeopleRosterBot) => AskedRemove | undefined;
  canShareBot?: (bot: PeopleRosterBot) => ShareSwitch | undefined;
  isShared?: (bot: PeopleRosterBot) => boolean;
  /** Set only while the person still has "Can make bots work" from 1.0.351: takes it away. */
  endWorks?: (personId: string) => (() => void) | undefined;
  onLetBackIn?: (person: PeopleRosterPerson) => void;
  footer?: ReactNode;
  problem?: RoomProblemMessage | null;
  codeChanged?: boolean;
  dialogs?: ReactNode;
}

function PeopleListBody({ roster, workers, focusWorker, onMention, onClose, actions }: { roster: PeopleRoster; workers?: MemberWorkersData; focusWorker?: { workerId?: string; seq: number }; onMention?: (peer: MentionPeer) => void; onClose?: () => void; actions?: PeopleActions }) {
  const { t } = useI18n();
  const phone = useIsPhone();
  const [menu, setMenu] = useState<{ key: string; x: number; y: number; opener: HTMLElement; anchor: string; align?: "left" | "right"; label: string; items: readonly ContextActionItem[] } | null>(null);
  const menuPresence = usePresence(menu);
  const { rows: orderedPeople, hold } = useHeldOrder(roster.people);
  const { byBot: workersByBot, strays: strayWorkers } = useMemo(() => groupMemberWorkers(roster, workers), [roster, workers]);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (!focusWorker || !listRef.current) return;
    const rows = [...listRef.current.querySelectorAll<HTMLElement>("[data-member-worker]")];
    const target = focusWorker.workerId ? rows.find((row) => row.dataset.memberWorker === focusWorker.workerId) : rows[0];
    target?.scrollIntoView?.({ block: "nearest" });
  }, [focusWorker]);

  const botNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const bot of roster.bots) counts.set(bot.name, (counts.get(bot.name) ?? 0) + 1);
    return counts;
  }, [roster.bots]);

  // Escape makes restored focus keyboard-visible. Mouse opens use the same row opener as right-click.
  const moreOpener = (event: ReactMouseEvent<HTMLButtonElement>) =>
    phone || event.detail === 0 ? event.currentTarget : event.currentTarget.closest("li")!;

  const openActionMenu = (
    key: string,
    label: string,
    items: readonly ContextActionItem[],
    x: number,
    y: number,
    opener: HTMLElement,
    anchor: string,
    align: "left" | "right" = "left",
  ) => {
    if (!items.length) return;
    setMenu({ key, x, y, opener, anchor, align, label, items });
  };

  const botItems = (bot: PeopleRosterBot, shareBot?: ShareSwitch, removeBot?: AskedRemove): ContextActionItem[] => {
    const items: ContextActionItem[] = [];
    if (onMention) {
      items.push({
        id: "message",
        label: t("show.message"),
        icon: <MessageSquare size={15} className="shrink-0 text-ink-secondary" />,
        onSelect: () => {
          onMention({ id: bot.id, name: bot.name });
          onClose?.();
        },
      });
    }
    if (shareBot) {
      items.push({
        id: "share",
        label: t("teamRoom.shareEveryone"),
        icon: <Users size={15} className="shrink-0 text-ink-secondary" />,
        checked: shareBot.on,
        onSelect: shareBot.onToggle,
      });
    }
    if (removeBot) {
      items.push({
        id: "remove",
        label: t("teamRoom.remove"),
        icon: <Trash2 size={15} className="shrink-0" />,
        danger: true,
        onSelect: () => runAskedRemove(removeBot),
      });
    }
    return items;
  };

  const personItems = (person: PeopleRosterPerson, endWorks?: () => void, removePerson?: () => void): ContextActionItem[] => {
    if (person.kind === "you") return [];
    const items: ContextActionItem[] = [];
    if (onMention) {
      items.push({
        id: "message",
        label: t("show.message"),
        icon: <MessageSquare size={15} className="shrink-0 text-ink-secondary" />,
        onSelect: () => {
          onMention({ id: person.id, name: person.name });
          onClose?.();
        },
      });
    }
    if (endWorks) {
      items.push({
        id: "can-work",
        label: t("teamRoom.canWork"),
        icon: <Bot size={15} className="shrink-0 text-ink-secondary" />,
        checked: true,
        onSelect: endWorks,
      });
    }
    if (removePerson) {
      items.push({
        id: "remove",
        label: t("teamRoom.remove"),
        icon: <Trash2 size={15} className="shrink-0" />,
        danger: true,
        onSelect: removePerson,
      });
    }
    return items;
  };

  const memberContextProps = (openMenu: ((x: number, y: number, opener: HTMLElement) => void) | null) => {
    if (!openMenu) return {};
    const holdProps = holdToOpen(openMenu);
    return {
      ...holdProps,
      onTouchStart: (e: React.TouchEvent<HTMLElement>) => {
        if (e.target instanceof Element && e.target.closest(ROW_CONTROL)) return;
        holdProps.onTouchStart?.(e);
      },
      onContextMenu: (e: ReactMouseEvent<HTMLElement>) => {
        if (isTouchPrimary() || !(e.target instanceof Element) || e.target.closest(ROW_CONTROL)) return;
        e.preventDefault();
        e.stopPropagation();
        openMenu(e.clientX, e.clientY, e.currentTarget);
      },
      onKeyDown: (e: ReactKeyboardEvent<HTMLElement>) => {
        if (e.key !== "ContextMenu" && !(e.shiftKey && e.key === "F10")) return;
        if (e.target instanceof Element && e.target.closest(ROW_CONTROL)) return;
        e.preventDefault();
        const rect = e.currentTarget.getBoundingClientRect();
        openMenu(rect.left + rect.width / 2, rect.top + rect.height / 2, e.currentTarget);
      },
    };
  };

  const renderBot = (bot: PeopleRosterBot) => {
    const removeBot = actions?.canRemoveBot?.(bot);
    const items = botItems(bot, actions?.canShareBot?.(bot), removeBot);
    const botKey = `bot:${bot.id}`;
    const sameName = (botNameCounts.get(bot.name) ?? 0) > 1;
    const menuLabel = t("show.moreActionsNamed", { name: sameName && bot.modelText ? `${bot.name} (${bot.modelText})` : bot.name });
    const menuOpen = menu?.key === botKey;
    const word = bot.unreachablePc !== undefined ? "unreachable" : bot.status === "waiting" || bot.status === "queued" ? bot.status : undefined;
    const working = !word && bot.status === "working" ? t(JOB_LABEL.working) : undefined;
    const shared = actions?.isShared?.(bot);
    const letters = [...bot.name];
    const identity = (
      <span className={cn("flex min-w-0 items-center gap-1.5", word ? "w-0 min-w-full" : "flex-1")}>
        <span className="truncate font-medium text-ink">{bot.name}</span>
        {bot.isLead && <span className={DEMO_CHIP}>{t("room.lead")}</span>}
        {/* Only the model: a bot's own title can be a line from its private instructions. */}
        {bot.modelText && bot.modelDriverKind && (
          <span data-bot-model-line title={bot.modelText} className="flex h-4.5 min-w-3.5 shrink-[9999] flex-wrap gap-x-1 overflow-y-clip text-[12px] leading-4.5 text-ink-secondary">
            <span className="flex h-4.5 shrink-0 items-center"><ProviderBrandMark driverKind={bot.modelDriverKind} size={14} className="shrink-0" /></span>
            <span className="whitespace-nowrap">{bot.modelText}</span>
          </span>
        )}
      </span>
    );
    return (
      <Fragment key={botKey}>
        <li
          data-member="bot"
          data-room-bot={bot.id}
          className="@container"
          {...memberContextProps(items.length ? (x, y, opener) => openActionMenu(botKey, menuLabel, items, x, y, opener, "[data-member]") : null)}
        >
          <div className={cn("group/row flex min-h-[36px] items-center gap-2 py-1 pl-9 pr-3 text-[13px] hover:bg-raised/50", menuOpen && "bg-raised/50")}>
            <span role={working && "img"} aria-label={working} title={working} className={cn("flex shrink-0 *:pointer-events-none", word && "min-h-7 items-center self-start")}>
              <RoomBotAvatar bot={bot.avatar} state="happy" size={22} orbitRing={working ? "still" : false} />
            </span>
            {word ? (
              // the status goes below the name when it would leave less than eight letters of it
              <span className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2">
                <span className="flex min-h-7 min-w-0 grow basis-min flex-col justify-center">
                  {identity}
                  <span aria-hidden className="invisible flex h-0 gap-1.5 whitespace-pre font-medium">
                    <span data-least={letters.length > 8 ? `${letters.slice(0, 8).join("")}…` : bot.name} className="before:content-[attr(data-least)]" />
                    {bot.isLead && <span data-least={t("room.lead")} className={cn(DEMO_CHIP, "before:content-[attr(data-least)]")} />}
                    {bot.modelText && bot.modelDriverKind && <span className="w-3.5" />}
                  </span>
                </span>
                <span className="max-w-[calc(100cqw-78px)] shrink-0"><WorkerStatus state={JOB_MARK[word]} label={t(JOB_LABEL[word], { name: bot.unreachablePc ?? "" })} /></span>
              </span>
            ) : identity}
            <span className={cn("flex shrink-0 items-center", word && "min-h-7 self-start", word && !shared && "-ml-2", !items.length && "mr-8")}>
              {shared && <span data-bot-shared title={t("teamRoom.sharedEveryone")} className={SOFT_CHIP}>{t("teamRoom.shared")}</span>}
              {items.length > 0 && (
                <button
                  type="button"
                  data-member-more
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-label={menuLabel}
                  onMouseDown={(event) => { if (menuOpen) event.stopPropagation(); }}
                  onClick={(event) => {
                    if (menuOpen) return setMenu(null);
                    const rect = event.currentTarget.getBoundingClientRect();
                    openActionMenu(botKey, menuLabel, items, rect.right, rect.bottom + 4, moreOpener(event), "[data-member-more]", "right");
                  }}
                  className={cn(
                    MORE_CLASS,
                    !phone && !menuOpen && HOVER_MORE_CLASS,
                    menuOpen && "bg-raised text-ink",
                  )}
                >
                  <MoreHorizontal size={15} />
                </button>
              )}
            </span>
          </div>
        </li>
        <MemberWorkerRows items={workersByBot.get(bot.id)} livePanes={workers?.livePanes ?? null} onOpenTerminalPane={workers?.onOpenTerminalPane} onClose={onClose} />
      </Fragment>
    );
  };

  return (
    <>
      <div className="show-people-scroll min-h-0 flex-1 overflow-y-auto">
        <ul ref={listRef} aria-label={t("show.members")} {...hold}>
          {orderedPeople.map((person, index) => {
            const divider = index > 0 ? "border-t border-hairline/40" : undefined;
            const removePerson = actions?.canRemovePerson?.(person);
            const items = personItems(person, actions?.endWorks?.(person.id), removePerson);
            const personKey = `person:${person.id}`;
            const menuLabel = t("show.moreActionsNamed", { name: person.name });
            const menuOpen = menu?.key === personKey;
            return (
              <Fragment key={personKey}>
                {person.kind === "you" && actions?.editableSelf ? (
                  <RoomOwnName compact name={actions.selfName ?? person.name} fallback={actions.selfFallback} online={person.here} imageUrl={person.photo} />
                ) : (
                  <li
                    data-member="person"
                    className={divider}
                    {...memberContextProps(items.length ? (x, y, opener) => openActionMenu(personKey, menuLabel, items, x, y, opener, "[data-member]") : null)}
                  >
                    <div className={cn("group/row flex min-h-[36px] items-center gap-2.5 px-3 py-1 text-[13.5px] hover:bg-raised/50", menuOpen && "bg-raised/50")}>
                      <PersonFace name={person.name} imageUrl={person.photo} online={person.here} />
                      <span className="flex min-w-0 flex-1 items-center gap-1.5">
                        <span className="min-w-0 truncate font-medium text-ink">{person.name}</span>
                        {person.role && <span className="shrink-0 text-[12px] text-ink-secondary">{person.role}</span>}
                      </span>
                      <span className="flex shrink-0 items-center">
                        {items.length > 0 && (
                          <button
                            type="button"
                            data-member-more
                            aria-haspopup="menu"
                            aria-expanded={menuOpen}
                            aria-label={menuLabel}
                            onMouseDown={(event) => { if (menuOpen) event.stopPropagation(); }}
                            onClick={(event) => {
                              if (menuOpen) return setMenu(null);
                              const rect = event.currentTarget.getBoundingClientRect();
                              openActionMenu(personKey, menuLabel, items, rect.right, rect.bottom + 4, moreOpener(event), "[data-member-more]", "right");
                            }}
                            className={cn(
                              MORE_CLASS,
                              !phone && !menuOpen && HOVER_MORE_CLASS,
                              menuOpen && "bg-raised text-ink",
                            )}
                          >
                            <MoreHorizontal size={15} />
                          </button>
                        )}
                      </span>
                    </div>
                  </li>
                )}
                {person.bots.map(renderBot)}
              </Fragment>
            );
          })}
          {(roster.removed ?? []).map((person) => (
            <li key={`removed:${person.id}`} data-room-removed className="border-t border-hairline/40">
              <div className="flex min-h-[36px] items-center gap-2.5 px-3 py-1 text-[13.5px]">
                <span className="pointer-events-none flex shrink-0">
                  <InitialsAvatar initials={profileInitials({ name: person.name })} size={24} tone="bg-control" />
                </span>
                <span className="min-w-0 flex-1 truncate text-ink-secondary">{person.name}</span>
                {actions?.onLetBackIn && (
                  <button
                    type="button"
                    onClick={() => actions.onLetBackIn?.(person)}
                    aria-label={t("teamRoom.letBackNamed", { name: person.name })}
                    className="shrink-0 rounded-md px-2 py-1 text-[12px] font-medium text-accent-text hover:bg-raised"
                  >
                    {t("teamRoom.letBack")}
                  </button>
                )}
              </div>
            </li>
          ))}
          {((roster.strays?.length ?? 0) > 0 || strayWorkers.length > 0) && (
            <>
              <li className="border-t border-hairline/40 px-3 pb-0.5 pt-2 text-[12px] text-ink-secondary">{t("teamRoom.notInGroup")}</li>
              {(roster.strays ?? []).map(renderBot)}
              <MemberWorkerRows items={strayWorkers} stray livePanes={workers?.livePanes ?? null} onOpenTerminalPane={workers?.onOpenTerminalPane} onClose={onClose} />
            </>
          )}
        </ul>
        {actions?.footer && <div className="border-t border-hairline/40 py-0.5">{actions.footer}</div>}
        {actions?.codeChanged && <p role="status" className="px-3 pb-2 text-[12.5px] text-ink-secondary">{t("teamRoom.codeChanged")}</p>}
        {actions?.problem && <p role="alert" className="px-3 pb-2 text-[12.5px] text-danger">{typeof actions.problem === "string" ? t(actions.problem) : actions.problem.said}</p>}
      </div>
      {actions?.dialogs}
      {menuPresence.mounted && menuPresence.value && (
        <ContextActionMenu
          x={menuPresence.value.x}
          y={menuPresence.value.y}
          opener={menuPresence.value.opener}
          anchor={menuPresence.value.anchor}
          align={menuPresence.value.align}
          label={menuPresence.value.label}
          items={menuPresence.value.items}
          closing={menuPresence.closing}
          onClose={() => setMenu(null)}
        />
      )}
    </>
  );
}

function HostPeopleBody({ groupId, roster, workers, focusWorker, onMention, onClose }: { groupId: string; roster: PeopleRoster; workers?: MemberWorkersData; focusWorker?: { workerId?: string; seq: number }; onMention?: (peer: MentionPeer) => void; onClose?: () => void }) {
  const { state } = useStore();
  const group = state.groups.find((candidate) => candidate.id === groupId);
  if (!group) return <PeopleListBody roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />;
  return <HostPeopleManageBody group={group} selfName={state.config?.profile?.name ?? ""} roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />;
}

function HostPeopleManageBody({ group, selfName, roster, workers, focusWorker, onMention, onClose }: { group: Group; selfName: string; roster: PeopleRoster; workers?: MemberWorkersData; focusWorker?: { workerId?: string; seq: number }; onMention?: (peer: MentionPeer) => void; onClose?: () => void }) {
  const { t } = useI18n();
  const manage = useHostPeopleManage(group);
  const draft = useBotsDraft();
  const localIds = new Set(group.memberIds);

  return (
    <PeopleListBody
      roster={roster}
      workers={workers}
      focusWorker={focusWorker}
      onMention={onMention}
      onClose={onClose}
      actions={{
        editableSelf: true,
        selfName,
        selfFallback: t("teamRoom.host"),
        canRemovePerson: (person) =>
          person.kind === "person" && group.hosted ? () => manage.askRemovePerson({ id: person.id, name: person.name }) : undefined,
        canRemoveBot: (bot) => {
          const isLocal = localIds.has(bot.id);
          if (!isLocal && !group.hosted) return undefined;
          return isLocal ? manage.removeLocalBot(bot) : manage.removeRemoteBot(bot);
        },
        canShareBot: manage.shareableBot,
        isShared: manage.isShared,
        endWorks: manage.endWorks,
        onLetBackIn: group.hosted ? (person) => void manage.letBack(person.id) : undefined,
        footer: (
          <>
            <HostAddBot group={group} draft={draft} />
            <HostInviteCode group={group} autoFetch={false} compact />
            <HostGuestLink group={group} compact />
          </>
        ),
        problem: manage.problem,
        codeChanged: manage.codeChanged,
        dialogs: manage.dialogs,
      }}
    />
  );
}

function JoinedPeopleBody({ roomId, roster, workers, focusWorker, onMention, onClose }: { roomId: string; roster: PeopleRoster; workers?: MemberWorkersData; focusWorker?: { workerId?: string; seq: number }; onMention?: (peer: MentionPeer) => void; onClose?: () => void }) {
  const room = useActiveJoinedRoom(roomId);
  if (!room) return <PeopleListBody roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />;
  return <JoinedPeopleManageBody room={room} roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />;
}

function JoinedPeopleManageBody({ room, roster, workers, focusWorker, onMention, onClose }: { room: NonNullable<ReturnType<typeof useActiveJoinedRoom>>; roster: PeopleRoster; workers?: MemberWorkersData; focusWorker?: { workerId?: string; seq: number }; onMention?: (peer: MentionPeer) => void; onClose?: () => void }) {
  const manage = useJoinedPeopleManage(room);
  const draft = useBotsDraft();
  const canEdit = room.status === "joined";
  const hasFooter = canEdit && (Boolean(room.state?.teamBots) || manage.owner);

  return (
    <PeopleListBody
      roster={roster}
      workers={workers}
      focusWorker={focusWorker}
      onMention={onMention}
      onClose={onClose}
      actions={{
        editableSelf: canEdit,
        canRemovePerson: (person) =>
          person.kind === "person" && manage.askRemovePerson ? () => manage.askRemovePerson?.({ id: person.id, name: person.name }) : undefined,
        canRemoveBot: (bot) => manage.removableBot(bot),
        canShareBot: manage.shareableBot,
        isShared: manage.isShared,
        endWorks: manage.endWorks,
        footer: hasFooter ? (
          <>
            <JoinedAddBot room={room} draft={draft} />
            <JoinedInviteCode room={room} compact />
          </>
        ) : undefined,
        problem: manage.problem,
        codeChanged: manage.codeChanged,
        dialogs: manage.dialogs,
      }}
    />
  );
}

/** The side pane's Members tab uses the roster and active workers its chat hands over. */
export const PeoplePage = memo(function PeoplePage({ roster, workers, focusWorker, target, onMention, onClose, maximized }: { roster: PeopleRoster; workers?: MemberWorkersData; focusWorker?: { workerId?: string; seq: number }; target?: PeopleTarget; onMention?: (peer: MentionPeer) => void; onClose?: () => void; maximized: boolean }) {
  const { t } = useI18n();
  return (
    <div data-people-list className="verify-watch-frame show-workers" data-maximized={maximized || undefined}>
      <div className="verify-watch-bar show-frame-bar">
        {roster.face ? <WorkerCrest face={roster.face} size={38} /> : <span aria-hidden className="show-workers-crest"><Users size={20} /></span>}
        <div className="show-workers-title">
          <h2 className="show-frame-name">{roster.name}</h2>
          <p>{t("show.peopleHere", { count: roster.people.length + roster.bots.length })}</p>
        </div>
      </div>
      {target?.kind === "host" ? (
        <HostPeopleBody groupId={target.groupId} roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />
      ) : target?.kind === "joined" ? (
        <JoinedPeopleBody roomId={target.roomId} roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />
      ) : (
        <PeopleListBody roster={roster} workers={workers} focusWorker={focusWorker} onMention={onMention} onClose={onClose} />
      )}
    </div>
  );
});

export const JOB_MARK = { queued: "ended", working: "working", waiting: "waiting", done: "done", failed: "failed", cancelled: "ended", unreachable: "failed" } as const satisfies Record<GroupJobState, WorkerShownState>;
export const JOB_LABEL = { queued: "workers.queued", working: "workers.working", waiting: "workers.needsSomeone", done: "workers.done", failed: "workers.failed", cancelled: "workers.cancelled", unreachable: "groupJobs.cantReach" } as const satisfies Record<GroupJobState, string>;

/** Registered shared helper receipts for a group, never read from chat history. */
function HelperJobEntries({ jobs }: { jobs: readonly GroupJob[] }) {
  const { t } = useI18n();
  return (
    <ul data-group-jobs className="min-h-0 shrink-0 overflow-y-auto">
      {jobs.map((job) => {
        const time = new Date(job.since);
        return (
          <li key={job.id}>
            <div data-group-job={job.id} data-job-state={job.state} className={cn(ENTRY_CLASS, "px-3")}>
              <WorkerMark provider={null} />
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="break-words font-medium text-ink">{job.bot} · {job.nick ?? job.id.slice(7)}</span>
                <span data-job-meta className="break-words text-[12.5px] text-ink-secondary">
                  {job.pc} · <time dateTime={time.toISOString()}>{time.toLocaleString()}</time>
                </span>
              </span>
              <WorkerStatus state={job.state === "unreachable" ? "ended" : JOB_MARK[job.state]} label={t(job.state === "unreachable" ? "groupJobs.unknown" : JOB_LABEL[job.state])} />
            </div>
          </li>
        );
      })}
    </ul>
  );
}
/** A terminal header's chip for its listed panes. Opens the worker list. */
export function WorkerChip({ name, runs, livePanes = null, paneLabels, endedPanes, activities, waitForLive = false, onOpenTerminalPane, onOpenTerminal, hotkeyOf, className }: { name: string; runs: ShownRun[]; livePanes?: Set<string> | null; paneLabels?: ReadonlyMap<string, PaneLabel>; activities?: ReadonlyMap<string, WorkerActivity>; endedPanes?: ReadonlySet<string>; waitForLive?: boolean; onOpenTerminalPane?: (sessionId: string) => void; onOpenTerminal?: () => void; hotkeyOf?: (sessionId: string | null) => number | undefined; className?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  useEffect(() => { if (open) trackScreen("workers"); }, [open]);
  const [right, setRight] = useState(0);
  const [width, setWidth] = useState(440);
  const rootRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();
  const listed = livePanes === null && waitForLive ? [] : listedRuns(runs, livePanes, paneLabels, endedPanes, activities);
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
