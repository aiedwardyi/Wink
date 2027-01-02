import { randomUUID } from "node:crypto";
import type { RootStart } from "./comms-root.ts";
import type { Message, Store } from "./store.ts";
import { orphans, receiptSnapshot } from "./delegation-ledger.ts";
import { ownNoteIds } from "./message-db.ts";
import { paneAsker, paneStopped } from "./pane-owners.ts";
import { isVoiceLine } from "../shared/live-call.ts";
import { takenBack } from "../shared/open-question.ts";

export const PANE_WAKE_PROMPT = "A pane note arrived. Act on it.";
export const REPORT_WAKE_PROMPT = "A team report arrived. Tell the user in a few lines what it says. This turn can only read; act on it once they write.";
export const PANE_WAKE_DEBOUNCE_MS = 3_000;

const readyPeer = (botId: string) => receiptSnapshot().some(row =>
  row.toBotId === botId && row.state === "ready" && !orphans.has(row.id));

export interface WakeAdmission { webhook?: boolean; /** For a teammate's reply, not a pane note. */ reply?: true; rootId: string | null }

export interface PaneWakeDeps {
  enabled(botId: string, threadId: string): boolean;
  busy(botId: string, threadId: string): boolean;
  paused?(botId: string, threadId: string): boolean;
  /** A user turn since the note already delivered it. */
  hasNotes(threadId: string, botId: string): boolean;
  account?(botId: string): string | undefined;
  held?(botId: string, threadId: string): boolean;
  /** Every pane was closed by this bot's own terminal_close. */
  closedByBot?(botId: string, paneIds: string[]): Promise<boolean>;
  /** A burst was dropped because the bot closed all its panes, or the model refused its turn. */
  skipped?(botId: string, threadId: string, refused?: boolean): void;
  /** Starts with the admission's own root, never a re-read. */
  wake(botId: string, threadId: string, admission: WakeAdmission): void | Promise<unknown>;
  admit?(botId: string, threadId: string): WakeAdmission;
  /** What waitingSince says of this chat may be new. */
  changed?(threadId: string): void;
}

export const isReportNote = (message: Message) => message.kind === "note" && Boolean(message.reportIds?.length);
/** Anyone with an account can send a report, so one from outside the owner's PCs gets a read-only turn. */
export const isForeignReport = (message: Message) => isReportNote(message) && message.knownReport !== true;

/** The user's own message carried the notes before it; a teammate's peer turn held them. */
export const endsNoteWindow = (message: Message) =>
  message.role === "user" && message.kind === "text" && Boolean(message.text?.trim()) && !message.steered && !message.quick && !message.from?.botId && !isVoiceLine(message) && !takenBack(message);

export function isWakeNote(message: Message): boolean {
  return (!message.quiet || isReportNote(message)) && !message.comm?.read && (message.kind === "note" || (message.kind === "activity" && message.comm?.peer === "reply" && message.comm.wake === true));
}

/** Walk the current branch. Past a send or watermark only explicitly held rows qualify. */
export function* paneNoteWindow(newestFirst: Iterable<Message>, deliveredId?: string, pendingIds?: readonly string[], skip?: ReadonlySet<string>, skippedId?: string) {
  const pending = new Set(pendingIds);
  let past = false;
  for (const row of newestFirst) {
    if (row.id === skippedId) break;
    if (row.id === deliveredId || (!skip?.has(row.id) && endsNoteWindow(row))) past = true;
    const held = pending.delete(row.id);
    if ((!past || held) && !skip?.has(row.id)) yield row;
    if (past && !pending.size) break;
  }
}

export function* backwards(rows: readonly Message[]) {
  for (let i = rows.length - 1; i >= 0; i--) yield rows[i]!;
}

/** A pane-note wake's own root, keyed to the newest note so a retry of the same burst reuses it. */
export function paneWakeStart(newestFirst: Iterable<Message>): Extract<RootStart, { kind: "scheduled" }> {
  let newest: string | undefined;
  for (const row of newestFirst) if (isWakeNote(row)) { newest = row.id; break; }
  return { kind: "scheduled", fireKey: `pane:${newest ?? randomUUID()}` };
}

type NoteStore = Pick<Store, "taskByThread" | "activePathBack" | "onActivePath">;

/** A chat's paneNoteWindow. A held note that left the path is not looked for: the whole chat would be read for it. */
function waitingRows(store: NoteStore, botId: string | undefined, threadId: string, skipped = false) {
  const task = botId ? store.taskByThread(botId, threadId) : undefined;
  const held = task?.paneNotesPendingIds?.length ? [...store.onActivePath(threadId, task.paneNotesPendingIds)] : undefined;
  return paneNoteWindow(store.activePathBack(threadId, task ?? {}), task?.paneNotesDeliveredId ?? undefined, held, undefined, skipped ? task?.paneNotesSkippedId : undefined);
}

/** Whether a note waits that the next wake turn takes. */
export function wakeNoteWaiting(store: NoteStore, botId: string | undefined, threadId: string): boolean {
  for (const row of waitingRows(store, botId, threadId, true)) if (!row.verify && isWakeNote(row) && row.text?.trim() && !(botId && row.workerSessionId && paneStopped(botId, row.workerSessionId))) return true;
  return false;
}

export function paneNoteWaiting(store: Pick<Store, "bot"> & NoteStore, botId: string, threadId: string): boolean {
  const sharing = store.bot(botId)?.shareTerminalWithChat !== false;
  for (const message of waitingRows(store, botId, threadId)) {
    if (message.kind === "note" && (sharing || isReportNote(message)) && isWakeNote(message) && message.text?.trim()) return true;
  }
  return false;
}

export function heldPaneNoteWaiting(store: Store, botId: string, threadId: string, matches: (row: Message) => boolean): boolean {
  const ids = store.taskByThread(botId, threadId)?.paneNotesPendingIds?.filter((id) => {
    const row = store.row(threadId, id);
    return row?.kind === "note" && isWakeNote(row) && !!row.text?.trim() && matches(row);
  });
  return !!ids?.length && store.onActivePath(threadId, ids).size > 0;
}

export function paneWakeEnabled(store: Store, botId: string, threadId: string): boolean {
  const bot = store.bot(botId);
  if (!bot) return false;
  if (bot.shareTerminalWithChat !== false) return true;
  for (const message of waitingRows(store, botId, threadId, true)) {
    if ((message.kind === "activity" || isReportNote(message)) && isWakeNote(message) && message.text?.trim()) return true;
  }
  return false;
}

/** Only foreign reports wait. Beside any other note they stay held until that note had its normal turn. */
export function reportWake(store: Pick<Store, "bot"> & NoteStore, botId: string, threadId: string): boolean {
  const sharing = store.bot(botId)?.shareTerminalWithChat !== false;
  let report = false;
  for (const row of waitingRows(store, botId, threadId)) {
    if (!isWakeNote(row) || !row.text?.trim()) continue;
    if (isForeignReport(row)) report = true;
    else if (sharing || row.kind !== "note" || isReportNote(row)) return false;
  }
  return report;
}

export function hasLocalUndeliveredPaneNote(messages: Message[], deliveredId: string | undefined, deviceId: string, skippedId?: string): boolean {
  return localNoteBack(messages.toReversed(), deliveredId, deviceId, skippedId);
}

function localNoteBack(newestFirst: Iterable<Message>, deliveredId: string | undefined, deviceId: string, skippedId?: string, pendingIds?: string[]): boolean {
  for (const message of paneNoteWindow(newestFirst, deliveredId, pendingIds, undefined, skippedId)) {
    if (!message.quiet && isWakeNote(message) && message.text?.trim() && message.origin === deviceId) return true;
  }
  return false;
}

export interface PaneWakeChat { botId: string; threadId: string; deliveredId: string | null; skippedId?: string; pendingIds?: string[] }

/** Open chats that track pane note delivery, in bot order. */
export function paneWakeChats(store: Pick<Store, "bots" | "taskByThread">, joined?: ReadonlySet<string>): PaneWakeChat[] {
  return store.bots.flatMap(bot => (bot.tasks ?? []).flatMap(task => {
    if (task.threadId !== bot.threadId && !joined?.has(task.threadId)) return [];
    return task.paneNotesDeliveredId === undefined ? [] : [{ botId: bot.id, threadId: task.threadId, deliveredId: task.paneNotesDeliveredId, skippedId: task.paneNotesSkippedId, pendingIds: task.paneNotesPendingIds }];
  }));
}

/** The chats whose stored local pane notes were never delivered; reads only each chat's tail. */
export function bootPaneWakes(chats: PaneWakeChat[], back: (threadId: string) => Iterable<Message>, deviceId: string): Array<{ botId: string; threadId: string }> {
  return chats.flatMap(({ botId, threadId, deliveredId, skippedId, pendingIds }) => (localNoteBack(back(threadId), deliveredId ?? undefined, deviceId, skippedId, pendingIds) ? [{ botId, threadId }] : []));
}

/** A helper's note wakes the bot on the PC it arrived on, so no other PC's wake turn takes it. */
export const wakesElsewhere = (row: Message, deviceId: string) =>
  row.kind === "note" && Boolean(row.origin) && row.origin !== deviceId && !row.comm && !row.workerPermission && !isReportNote(row);

/** So far a walk is cheaper than reading a chat's notes, and most end sooner. */
const OWED_WALK_ROWS = 4_096;

/** This PC's notes that no turn took yet, held ones aside: a held note that left the chat would have the whole chat read for it. */
export function owedNotes(store: Pick<Store, "taskByThread" | "activePathBack">, botId: string, threadId: string, deviceId: string): string[] {
  const task = store.taskByThread(botId, threadId);
  if (!task) return [];
  const owed: string[] = [];
  const pending = new Set(task.paneNotesPendingIds);
  let read = 0;
  let left: Set<string> | undefined;
  const path = store.activePathBack(threadId, { ...task, textOnly: true });
  for (const row of paneNoteWindow(path, task.paneNotesDeliveredId ?? undefined, undefined, undefined, task.paneNotesSkippedId)) {
    if (row.origin === deviceId && isWakeNote(row) && row.text?.trim() && !pending.has(row.id)) owed.push(row.id);
    left?.delete(row.id);
    if (++read === OWED_WALK_ROWS) {
      const known = new Set([...owed, ...pending]);
      left = new Set(ownNoteIds(threadId, deviceId).filter((id) => !known.has(id)));
    }
    if (left?.size === 0) break;
  }
  return owed;
}

interface WakeResult { ok: boolean; promptAccepted?: boolean; providerInstanceId?: string; stopReason?: string | null; /** Its notes wait for the chat's next turn. */ tooLong?: true }

interface Pending {
  botId: string;
  threadId: string;
  timer: ReturnType<typeof setTimeout> | null;
  panes: Set<string>;
  /** A note with no known pane joined: always wake. */
  unknownPane: boolean;
  notes: number;
  at: number;
  parked?: boolean;
  account?: string;
  errorId?: string;
}

/** One teacher turn per burst of pane notes, only once the bot is idle. */
export class PaneWakeScheduler {
  private readonly pending = new Map<string, Pending>();
  private readonly attempts = new Map<string, Pending>();
  private readonly firing = new Map<string, { resume?: () => void }>();
  private readonly deps: PaneWakeDeps;

  constructor(deps: PaneWakeDeps) {
    this.deps = deps;
  }

  noteArrived(botId: string, threadId: string, paneId?: string): void {
    if (!this.deps.enabled(botId, threadId) || this.deps.paused?.(botId, threadId)) return;
    const key = `${botId}\0${threadId}`;
    const entry = this.pending.get(key) ?? { botId, threadId, timer: null, panes: new Set(), unknownPane: false, notes: 0, at: Date.now() };
    entry.parked = false;
    if (paneId) entry.panes.add(paneId);
    else entry.unknownPane = true;
    entry.notes++;
    this.pending.set(key, entry);
    this.arm(key, entry);
    this.deps.changed?.(threadId);
  }

  /** Since when a report waits for the turn that takes it. A parked one has no turn coming. */
  waitingSince(botId: string, threadId: string, asks?: Set<string | undefined>): number | undefined {
    const entry = this.attempts.get(`${botId}\0${threadId}`) ?? this.pending.get(`${botId}\0${threadId}`);
    const stopped = entry && !entry.unknownPane && [...entry.panes].every((pane) => paneStopped(botId, pane));
    if (!entry || entry.parked || stopped || !this.needed(entry)) return undefined;
    for (const pane of entry.panes) if (!paneStopped(botId, pane)) asks?.add(paneAsker(botId, pane));
    return entry.at;
  }

  /** Let an already starting wake finish its check. A queued handoff goes before pending notes. */
  beforePeer(botId: string, threadId: string, resume: () => void): boolean {
    const key = `${botId}\0${threadId}`;
    const entry = this.pending.get(key);
    if (entry?.parked) return false;
    if (!entry && !this.firing.has(key)) return false;
    if (!this.firing.has(key) && readyPeer(botId)) return false;
    // The caller already ruled out active turns. A usage hold only blocks wakes.
    if (this.deps.busy(botId, threadId)) return false;
    if (entry) this.fire(key, entry);
    const flight = this.firing.get(key);
    if (!flight) return false;
    flight.resume = resume;
    return true;
  }

  /** Any turn settled: retry every burst that found its bot busy. */
  settled(): void {
    for (const [key, entry] of this.pending) this.arm(key, entry);
  }

  accountReady(account: string): void {
    for (const [key, entry] of [...this.pending]) {
      if (entry.parked && entry.account === account) {
        entry.parked = false;
        this.fire(key, entry);
      }
    }
  }

  /** Losing the race to start a turn does not count as an engine failure. */
  defer(botId: string, threadId: string): void {
    const key = `${botId}\0${threadId}`;
    const entry = this.attempts.get(key);
    if (!entry) return;
    this.attempts.delete(key);
    if (!this.pending.has(key)) this.pending.set(key, entry);
  }

  /** Reuse the first error row through all attempts at the same report. */
  errorRow<T extends { id: string } | undefined | null>(botId: string | undefined, threadId: string, write: (previous?: string) => T): T {
    const entry = botId && this.attempts.get(`${botId}\0${threadId}`);
    if (!entry) return write();
    const row = write(entry.errorId);
    if (row) entry.errorId = row.id;
    return row;
  }

  dispatchFailed(botId: string, threadId: string, message: string): void {
    this.completed(botId, threadId, { ok: false }, message === "cancelled" || message === "the room turn was cancelled" || message === "the room is no longer available");
  }

  completed(botId: string, threadId: string, event: WakeResult, stopped = false, moreNotes?: () => boolean): void {
    const key = `${botId}\0${threadId}`;
    const entry = this.attempts.get(key);
    this.attempts.delete(key);
    this.deps.changed?.(threadId);
    if (entry && event.stopReason === "refusal") return this.deps.skipped?.(botId, threadId, true);
    if (event.promptAccepted || event.ok && !stopped) {
      if (moreNotes?.()) this.noteArrived(botId, threadId);
      return;
    }
    if (entry && event.tooLong) return this.deps.skipped?.(botId, threadId, true);
    if (!entry || stopped || this.deps.held?.(botId, threadId) || this.pending.has(key)) return;
    // A handed reply becomes unread again only after the turn settles.
    entry.account = event.providerInstanceId ?? this.deps.account?.(botId);
    entry.parked = true;
    entry.unknownPane = true;
    this.pending.set(key, entry);
  }

  private needed({ botId, threadId }: Pending): boolean {
    return this.deps.enabled(botId, threadId) && !this.deps.paused?.(botId, threadId) && this.deps.hasNotes(threadId, botId);
  }

  forgetThread(threadId: string, of?: (ask?: string) => boolean): void {
    if (!of) return this.forget(entry => entry.threadId === threadId);
    for (const map of [this.attempts, this.pending]) {
      for (const [key, entry] of map) {
        if (entry.threadId !== threadId) continue;
        for (const pane of [...entry.panes]) if (of(paneAsker(entry.botId, pane))) entry.panes.delete(pane);
        if (entry.unknownPane && of(undefined)) entry.unknownPane = false;
        if (!entry.unknownPane && !entry.panes.size) {
          if (entry.timer) clearTimeout(entry.timer);
          map.delete(key);
        }
      }
    }
  }

  reconcile(botId: string, answeredThread?: string): void {
    for (const [key, entry] of this.pending) {
      if (entry.botId !== botId || !entry.parked || entry.threadId !== answeredThread && this.needed(entry)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(key);
    }
  }

  forgetBot(botId: string): void {
    this.forget(entry => entry.botId === botId);
  }

  private forget(matches: (entry: Pending) => boolean): void {
    for (const [key, entry] of this.attempts) if (matches(entry)) this.attempts.delete(key);
    for (const [key, entry] of this.pending) {
      if (!matches(entry)) continue;
      if (entry.timer) clearTimeout(entry.timer);
      this.pending.delete(key);
    }
  }

  private arm(key: string, entry: Pending): void {
    if (entry.parked || entry.timer) return;
    entry.timer = setTimeout(() => this.fire(key, entry), PANE_WAKE_DEBOUNCE_MS);
    entry.timer.unref?.();
  }

  private fire(key: string, entry: Pending): void {
    if (this.pending.get(key) !== entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (this.firing.has(key)) return;
    const { botId, threadId } = entry;
    if (this.deps.busy(botId, threadId) || readyPeer(botId)) return;
    if (!this.needed(entry)) {
      this.pending.delete(key);
      return;
    }
    const flight: { resume?: () => void } = {};
    this.firing.set(key, flight);
    void this.dispatch(key, entry).finally(() => {
      this.firing.delete(key);
      const next = this.pending.get(key);
      if (next && next !== entry) this.arm(key, next);
      flight.resume?.();
    });
  }

  /** Drops a burst whose panes the bot closed itself; any doubt wakes. */
  private async dispatch(key: string, entry: Pending): Promise<void> {
    const { botId, threadId } = entry;
    if (entry.unknownPane || !this.deps.closedByBot) {
      this.pending.delete(key);
      await this.wake(entry);
      return;
    }
    const notes = entry.notes;
    let closed = false;
    try {
      closed = await this.deps.closedByBot(botId, [...entry.panes]);
    } catch {}
    if (this.pending.get(key) !== entry) return;
    if (entry.notes !== notes) return this.arm(key, entry);
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (this.deps.busy(botId, threadId) || readyPeer(botId)) return;
    this.pending.delete(key);
    if (!this.needed(entry)) return;
    if (closed) {
      this.deps.changed?.(threadId);
      return this.deps.skipped?.(botId, threadId);
    }
    await this.wake(entry);
  }

  private async wake(entry: Pending) {
    const { botId, threadId } = entry;
    const admission = this.deps.admit ? this.deps.admit(botId, threadId) : { rootId: null };
    const key = `${botId}\0${threadId}`;
    this.attempts.set(key, entry);
    try {
      await this.deps.wake(botId, threadId, admission);
    } catch {
      if (this.attempts.get(key) === entry) this.completed(botId, threadId, { ok: false });
    }
  }
}
